// Dual-track & Before/After summarizer for `arcane.dual-bench.v1` reports.
//
// Two modes:
//  1. Single-report paired A/B:
//       node apps/desktop/test/summarize-dual-benchmark.mjs --report=<report.json>
//         [--label-before=Baseline] [--label-after=Candidate] [--format=markdown|json] [--out=<file>]
//     When the report holds two interleaved arms, per-case paired deltas are computed.
//  2. Two-report comparison (Before vs After, or App Track vs CLI Track):
//       node apps/desktop/test/summarize-dual-benchmark.mjs --before=<before.json> --after=<after.json>
//         [--label-before=Baseline] [--label-after=Candidate] [--format=markdown|json] [--out=<file>]
//
// Discipline (following prep-benchmark.md): per-case table first, failures are
// never hidden inside latency averages. A failed trial never counts as a latency
// win or participates in paired latency deltas.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPORT_SCHEMA = "arcane.dual-bench.v1";
export const SUMMARY_VERSION = 1;

export const HELP_TEXT = `Usage: node apps/desktop/test/summarize-dual-benchmark.mjs [options]

Summarizes "${REPORT_SCHEMA}" reports.

Single-report paired A/B mode:
  --report=<report.json>          Report containing one arm or interleaved A/B arms.
                                  Two arms => paired before/after deltas per case.
Two-report comparison mode (Before vs After, or App track vs CLI track):
  --before=<before.json>          Baseline report.
  --after=<after.json>            Candidate report.
Labels / formatting:
  --label-before=<text>           Name for the baseline/before side (default: arm/track name).
  --label-after=<text>            Name for the candidate/after side (default: arm/track name).
  --format=markdown|json          Output format (default markdown).
  --out=<file>                    Write output to a file instead of stdout.
  --help                          Show this help.

Metrics per case and aggregate:
  successRate (verified.ok && state === "completed"), within120sRate,
  successful p50Ms/p95Ms (p95 = max on small N), all-attempts meanMs,
  paired wins (afterFasterCount / bothSucceededCount), p50DeltaPct,
  mean turns, toolCallCount, skillReadCount, errorCount, indeterminateCount,
  and mean token breakdown (inputTokens, outputTokens, reasoningTokens).`;

const EXPERIENCE_TARGET_MS = 120_000;

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

export function parseSummarizerArgs(argv = []) {
  const options = {
    help: false,
    report: null,
    before: null,
    after: null,
    labelBefore: null,
    labelAfter: null,
    format: "markdown",
    out: null,
  };
  const map = new Map([
    ["report", "report"], ["before", "before"], ["after", "after"],
    ["label-before", "labelBefore"], ["label-after", "labelAfter"],
    ["format", "format"], ["out", "out"],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") { options.help = true; continue; }
    if (!raw.startsWith("--")) throw new Error(`Unexpected positional argument: ${raw}`);
    const eq = raw.indexOf("=");
    const name = eq === -1 ? raw.slice(2) : raw.slice(2, eq);
    if (name === "help") { options.help = true; continue; }
    if (!map.has(name)) throw new Error(`Unknown option --${name}; use --help`);
    let value;
    if (eq !== -1) value = raw.slice(eq + 1);
    else {
      i += 1;
      if (i >= argv.length) throw new Error(`Option --${name} requires a value`);
      value = argv[i];
    }
    options[map.get(name)] = value;
  }
  if (options.format && !["markdown", "json"].includes(String(options.format).toLowerCase())) {
    throw new Error(`Invalid --format=${options.format}; expected markdown or json`);
  }
  options.format = String(options.format ?? "markdown").toLowerCase();
  if (options.report) options.report = path.resolve(options.report);
  if (options.before) options.before = path.resolve(options.before);
  if (options.after) options.after = path.resolve(options.after);
  if (options.out) options.out = path.resolve(options.out);
  return options;
}

// ---------------------------------------------------------------------------
// Math / stats helpers
// ---------------------------------------------------------------------------

/** Nearest-rank quantile: on small N p95 equals the sample maximum. */
export function quantile(values, p) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

export function stats(values) {
  const list = values.filter((v) => Number.isFinite(v));
  if (!list.length) return { n: 0, p50: null, p95: null, mean: null };
  const sum = list.reduce((a, b) => a + b, 0);
  return { n: list.length, p50: quantile(list, 0.5), p95: quantile(list, 0.95), mean: Number((sum / list.length).toFixed(2)) };
}

function percentDelta(before, after) {
  if (before == null || after == null || !Number.isFinite(before) || !Number.isFinite(after) || before === 0) return null;
  return Number((((after - before) / before) * 100).toFixed(2));
}

function mean(values) {
  const list = values.filter((v) => Number.isFinite(v));
  if (!list.length) return null;
  return Number((list.reduce((a, b) => a + b, 0) / list.length).toFixed(2));
}

// ---------------------------------------------------------------------------
// Trial normalization
// ---------------------------------------------------------------------------

function trialSuccess(trial) {
  return trial?.state === "completed" && trial?.verified?.ok === true;
}

/** True for declarative Smart-Judge trials awaiting offline scoring (success === null). */
function trialPendingJudge(trial) {
  return trial?.verified?.mode === "smart-judge" && trial?.success === null;
}

function trialMs(trial) {
  return Number.isFinite(Number(trial?.ms)) ? Number(trial.ms) : null;
}

function trialUsage(trial) {
  const usage = trial?.usage ?? {};
  const input = Number(usage.inputTokens ?? 0) || 0;
  const cacheRead = Number(usage.cacheReadTokens ?? 0) || 0;
  const output = Number(usage.outputTokens ?? 0) || 0;
  const reasoning = Number(usage.reasoningTokens ?? 0) || 0;
  return { inputTokens: input, cacheReadTokens: cacheRead, outputTokens: output, reasoningTokens: reasoning };
}

/** Compute arm metrics for a list of trials (grouped by case). */
export function computeArmMetrics(trials, { experienceTargetMs = EXPERIENCE_TARGET_MS } = {}) {
  const list = Array.isArray(trials) ? trials : [];
  const succeeded = list.filter(trialSuccess);
  const successMs = succeeded.map(trialMs).filter((ms) => ms != null);
  const allMs = list.map(trialMs).filter((ms) => ms != null);
  const within = list.filter((trial) => trialSuccess(trial) && trialMs(trial) != null && trialMs(trial) <= experienceTargetMs).length;
  const usageRows = list.map(trialUsage);
  const toolCountOf = (t) => (Array.isArray(t?.toolCalls) ? t.toolCalls.length : 0);
  const toolCounts = list.map(toolCountOf);
  const successToolCounts = succeeded.map(toolCountOf);
  const successStepStats = stats(successToolCounts);
  const skillCounts = list.map((t) => (Array.isArray(t?.skillReads) ? t.skillReads.length : 0));
  const cliCounts = list.map((t) => (Array.isArray(t?.cliCommands) ? t.cliCommands.length : 0));
  const turns = list.map((t) => Number(t?.turns ?? 0) || 0);
  const errorCounts = list.map((t) => Number(t?.errorCount ?? 0) || 0);
  const indeterminateCounts = list.map((t) => Number(t?.indeterminateCount ?? 0) || 0);
  const successStats = stats(successMs);
  const pending = list.filter(trialPendingJudge);
  const pendingSet = new Set(pending);
  return {
    n: list.length,
    succeeded: succeeded.length,
    failed: list.length - succeeded.length,
    pendingJudge: pending.length,
    pendingJudgeIds: pending.map((t) => `${t?.sample ?? 0}:${t?.caseId ?? "?"}`),
    successRate: list.length ? Number((succeeded.length / list.length).toFixed(4)) : null,
    within120s: within,
    within120sRate: list.length ? Number((within / list.length).toFixed(4)) : null,
    p50Ms: successStats.p50,
    p95Ms: successStats.p95,
    successfulMeanMs: successStats.mean,
    meanMs: allMs.length ? Number((allMs.reduce((a, b) => a + b, 0) / allMs.length).toFixed(2)) : null,
    p50Steps: successStepStats.p50,
    p95Steps: successStepStats.p95,
    successfulMeanToolCallCount: successStepStats.mean,
    meanTurns: mean(turns),
    meanToolCallCount: mean(toolCounts),
    meanSkillReadCount: mean(skillCounts),
    meanCliCommandCount: mean(cliCounts),
    errorCount: errorCounts.reduce((a, b) => a + b, 0),
    indeterminateCount: indeterminateCounts.reduce((a, b) => a + b, 0),
    usage: {
      inputTokens: mean(usageRows.map((u) => u.inputTokens)),
      cacheReadTokens: mean(usageRows.map((u) => u.cacheReadTokens)),
      outputTokens: mean(usageRows.map((u) => u.outputTokens)),
      reasoningTokens: mean(usageRows.map((u) => u.reasoningTokens)),
    },
    failedTrials: list.filter((t) => !trialSuccess(t) && !pendingSet.has(t)).map((t) => ({
      sample: t?.sample ?? null,
      state: t?.state ?? null,
      verifiedOk: t?.verified?.ok ?? null,
      ms: trialMs(t),
      error: t?.error ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Report loading and side selection
// ---------------------------------------------------------------------------

export function validateReport(report, source = "report") {
  if (!report || typeof report !== "object") throw new Error(`${source}: not a JSON object`);
  if (report.schema !== REPORT_SCHEMA) throw new Error(`${source}: unsupported schema ${JSON.stringify(report.schema)} (expected ${REPORT_SCHEMA})`);
  if (!Array.isArray(report.trials)) throw new Error(`${source}: missing trials array`);
  return report;
}

export function loadReport(file) {
  const report = JSON.parse(fs.readFileSync(file, "utf8"));
  return validateReport(report, file);
}

/** List distinct arms/tracks present in a report. */
function sideTokens(report) {
  const tokens = [];
  const push = (token) => { if (token && !tokens.includes(token)) tokens.push(token); };
  for (const trial of report.trials) push(trial?.track ?? report.track ?? "unknown");
  const armNames = [...new Set(report.trials.map((t) => t?.arm).filter(Boolean))];
  for (const arm of armNames) push(arm);
  return { tokens, armNames };
}

function defaultLabel(report, side) {
  const track = report.track ?? "unknown";
  const arms = [...new Set(report.trials.map((t) => t?.arm).filter(Boolean))];
  if (side === "single") {
    const arm = arms.length === 1 ? arms[0] : null;
    return arm && track !== arm ? `${track}/${arm}` : (arm ?? track);
  }
  const arm = side === "before" ? arms[0] : arms.at(-1);
  if (track === "cli" || track === "app") {
    return `${track}${arm && arms.length > 1 ? `/${arm}` : ""}`;
  }
  return arm ?? track;
}

// ---------------------------------------------------------------------------
// Core summarization: single report (1 or 2 arms) and two-report comparison
// ---------------------------------------------------------------------------

function collectSides(reportBefore, reportAfter, options) {
  // Single interleaved report: split by its two arms.
  if (!reportAfter && reportBefore) {
    const report = reportBefore;
    const { armNames } = sideTokens(report);
    const arms = armNames.length ? armNames : ["all"];
    if (arms.length === 1) {
      const label = options.labelBefore ?? defaultLabel(report, "single");
      return [{ report, trials: [...report.trials], label, arm: arms[0], single: true }];
    }
    if (arms.length !== 2) throw new Error(`Report has ${arms.length} arms (${arms.join(", ")}); expected 1 or 2`);
    return [
      { report, trials: report.trials.filter((t) => t.arm === arms[0]), label: options.labelBefore ?? arms[0], arm: arms[0] },
      { report, trials: report.trials.filter((t) => t.arm === arms[1]), label: options.labelAfter ?? arms[1], arm: arms[1] },
    ];
  }
  // Two-report mode: one report per side. If both reports expose the same
  // single arm (e.g. candidate-only Before vs After runs, or app vs cli),
  // filter each side to that arm; otherwise keep every trial as-is.
  const beforeArms = new Set(reportBefore.trials.map((t) => t?.arm).filter(Boolean));
  const afterArms = new Set(reportAfter.trials.map((t) => t?.arm).filter(Boolean));
  const common = [...beforeArms].filter((arm) => afterArms.has(arm));
  const filterArm = common.length === 1 ? common[0] : null;
  return [
    {
      report: reportBefore,
      trials: filterArm ? reportBefore.trials.filter((t) => t.arm === filterArm) : [...reportBefore.trials],
      label: options.labelBefore ?? defaultLabel(reportBefore, "before"),
      arm: filterArm,
    },
    {
      report: reportAfter,
      trials: filterArm ? reportAfter.trials.filter((t) => t.arm === filterArm) : [...reportAfter.trials],
      label: options.labelAfter ?? defaultLabel(reportAfter, "after"),
      arm: filterArm,
    },
  ];
}

/**
 * Build a structured summary from 1 or 2 reports. Always produces per-case rows
 * first, then aggregate metrics and caveats.
 */
export function summarizeBenchmark({ report = null, before = null, after = null, labelBefore = null, labelAfter = null } = {}) {
  if (!before && !after && !report) throw new Error("Provide --report=<file> or both --before=<file> and --after=<file>; use --help");
  const reportBefore = before ?? report;
  const reportAfter = after ?? null;
  const beforeReport = reportBefore ? validateReport(reportBefore, "before") : null;
  const afterReport = reportAfter ? validateReport(reportAfter, "after") : null;
  const experienceTargetMs = beforeReport?.experiment?.experienceTargetMs ?? afterReport?.experiment?.experienceTargetMs ?? EXPERIENCE_TARGET_MS;
  const sides = collectSides(beforeReport, afterReport, { labelBefore, labelAfter });
  const isPaired = sides.length === 2;
  const [beforeSide, afterSide] = sides;

  // Determine ordered case ids from the side reports (not arm-split trials), so
  // a report whose trials belong to the other arm still contributes its cases.
  const sideReports = sides.map((side) => side.report).filter(Boolean);
  const caseIds = [];
  for (const source of sideReports) {
    for (const id of source?.experiment?.cases ?? []) if (!caseIds.includes(id)) caseIds.push(id);
  }
  for (const source of sideReports) {
    for (const trial of source?.trials ?? []) {
      if (trial?.caseId && !caseIds.includes(trial.caseId)) caseIds.push(trial.caseId);
    }
  }

  const trialsFor = (side, caseId) => side ? side.trials.filter((t) => t.caseId === caseId) : [];
  const cases = caseIds.map((caseId) => {
    const beforeTrials = trialsFor(beforeSide, caseId);
    const afterTrials = isPaired ? trialsFor(afterSide, caseId) : [];
    const beforeMetrics = computeArmMetrics(beforeTrials, { experienceTargetMs });
    const afterMetrics = isPaired ? computeArmMetrics(afterTrials, { experienceTargetMs }) : null;

    let pairedWinsCount = null;
    let afterFewerStepsCount = null;
    let bothSucceededCount = null;
    let pairedWinRate = null;
    let pairs = [];
    let p50DeltaPct = null;
    let stepsDeltaPct = null;
    if (isPaired && afterMetrics) {
      // Pair by sample index. Only pairs where BOTH sides succeeded count as
      // latency or step wins; a failed/fast trial never becomes a win.
      const bySample = (trials) => {
        const map = new Map();
        for (const trial of trials) {
          const key = trial?.sample ?? 0;
          if (!map.has(key)) map.set(key, trial);
        }
        return map;
      };
      const beforeBySample = bySample(beforeTrials);
      const afterBySample = bySample(afterTrials);
      const samples = [...new Set([...beforeBySample.keys(), ...afterBySample.keys()])].sort((a, b) => a - b);
      for (const sample of samples) {
        const a = beforeBySample.get(sample);
        const b = afterBySample.get(sample);
        if (!a || !b) continue;
        const aMs = trialMs(a);
        const bMs = trialMs(b);
        const aSteps = Array.isArray(a?.toolCalls) ? a.toolCalls.length : 0;
        const bSteps = Array.isArray(b?.toolCalls) ? b.toolCalls.length : 0;
        const both = trialSuccess(a) && trialSuccess(b) && aMs != null && bMs != null;
        pairs.push({
          sample,
          beforeMs: aMs,
          afterMs: bMs,
          beforeSteps: aSteps,
          afterSteps: bSteps,
          beforeSuccess: trialSuccess(a),
          afterSuccess: trialSuccess(b),
          bothSucceeded: both,
          fasterSide: both ? (aMs === bMs ? "tie" : (bMs < aMs ? "after" : "before")) : null,
          fewerStepsSide: both ? (aSteps === bSteps ? "tie" : (bSteps < aSteps ? "after" : "before")) : null,
          changePct: both && aMs > 0 ? Number((((bMs - aMs) / aMs) * 100).toFixed(2)) : null,
          stepsChangePct: both && aSteps > 0 ? Number((((bSteps - aSteps) / aSteps) * 100).toFixed(2)) : null,
        });
      }
      const validPairs = pairs.filter((p) => p.bothSucceeded);
      bothSucceededCount = validPairs.length;
      pairedWinsCount = validPairs.filter((p) => p.fasterSide === "after").length;
      afterFewerStepsCount = validPairs.filter((p) => p.fewerStepsSide === "after").length;
      pairedWinRate = bothSucceededCount ? Number((pairedWinsCount / bothSucceededCount).toFixed(4)) : null;
      p50DeltaPct = percentDelta(beforeMetrics.p50Ms, afterMetrics.p50Ms);
      stepsDeltaPct = percentDelta(
        beforeMetrics.successfulMeanToolCallCount ?? beforeMetrics.meanToolCallCount,
        afterMetrics.successfulMeanToolCallCount ?? afterMetrics.meanToolCallCount,
      );
    }

    const row = {
      caseId,
      before: { label: beforeSide?.label ?? null, ...beforeMetrics },
      ...(isPaired && afterMetrics ? { after: { label: afterSide?.label ?? null, ...afterMetrics } } : {}),
      ...(isPaired && afterMetrics ? {
        paired: {
          bothSucceededCount,
          afterFasterCount: pairedWinsCount,
          afterFewerStepsCount,
          pairedWinRate,
          p50DeltaPct,
          stepsDeltaPct,
          pairs,
        },
      } : {}),
    };
    return row;
  });

  const aggregateOf = (side) => computeArmMetrics(side?.trials ?? [], { experienceTargetMs });
  const aggregateBefore = aggregateOf(beforeSide);
  const aggregateAfter = isPaired ? aggregateOf(afterSide) : null;

  // Aggregate paired stats from case rows' pairs (across all cases).
  let aggregatePaired = null;
  if (isPaired && aggregateAfter) {
    const allPairs = cases.flatMap((row) => row.paired?.pairs ?? []);
    const valid = allPairs.filter((p) => p.bothSucceeded);
    aggregatePaired = {
      bothSucceededCount: valid.length,
      afterFasterCount: valid.filter((p) => p.fasterSide === "after").length,
      beforeFasterCount: valid.filter((p) => p.fasterSide === "before").length,
      ties: valid.filter((p) => p.fasterSide === "tie").length,
      afterFewerStepsCount: valid.filter((p) => p.fewerStepsSide === "after").length,
      beforeFewerStepsCount: valid.filter((p) => p.fewerStepsSide === "before").length,
      stepTies: valid.filter((p) => p.fewerStepsSide === "tie").length,
      pairedWinRate: valid.length ? Number((valid.filter((p) => p.fasterSide === "after").length / valid.length).toFixed(4)) : null,
      p50DeltaPct: percentDelta(aggregateBefore.p50Ms, aggregateAfter.p50Ms),
      stepsDeltaPct: percentDelta(
        aggregateBefore.successfulMeanToolCallCount ?? aggregateBefore.meanToolCallCount,
        aggregateAfter.successfulMeanToolCallCount ?? aggregateAfter.meanToolCallCount,
      ),
      successRateDelta: aggregateBefore.successRate != null && aggregateAfter.successRate != null
        ? Number((aggregateAfter.successRate - aggregateBefore.successRate).toFixed(4))
        : null,
    };
  }

  const metaSource = (side, primary, fallback) => {
    // In a single interleaved report both sides share the same report metadata.
    if (!isPaired) return primary ?? fallback ?? side?.report ?? null;
    return side?.report ?? primary ?? fallback ?? null;
  };
  const reportMeta = (source) => source ? {
    runId: source.runId ?? null,
    track: source.track ?? null,
    status: source.status ?? null,
    model: source.model ?? null,
    target: source.target ?? null,
    experiment: {
      suite: source.experiment?.suite ?? null,
      cases: source.experiment?.cases ?? [],
      arms: source.experiment?.arms ?? [],
      samplesPerCase: source.experiment?.samplesPerCase ?? null,
      taskTimeoutMs: source.experiment?.taskTimeoutMs ?? null,
      experienceTargetMs: source.experiment?.experienceTargetMs ?? experienceTargetMs,
      commit: source.experiment?.commit ?? null,
      inputs: source.experiment?.inputs ?? {},
    },
  } : null;

  const beforeTrack = beforeReport?.track ?? null;
  const afterTrack = afterReport?.track ?? null;
  const crossTrack = Boolean(beforeTrack && afterTrack && beforeTrack !== afterTrack);
  const pendingJudgeCount = aggregateBefore.pendingJudge + (aggregateAfter?.pendingJudge ?? 0);
  const caveats = [
    "Per-case rows come first; aggregate latency never hides failed trials.",
    "Success requires state === \"completed\" AND independently verified.ok === true.",
    "Declarative Smart-Judge trials (verified.mode === \"smart-judge\", success === null) are reported as pendingJudge, never as deterministic failures or latency wins.",
    "Successful-allowed latency uses only succeeded trials; all-attempts meanMs counts every attempt.",
    "p95 equals the sample maximum on small N; no claim about universal or cold-connection speed.",
    "Failed trials never count as paired latency wins; paired deltas use both-succeeded pairs only.",
    ...(pendingJudgeCount > 0 ? [`${pendingJudgeCount} trial(s) pending Smart-Judge scoring: run the judge over their trial-bundle.json before comparing success rates.`] : []),
    ...(crossTrack ? [`Cross-track comparison (${beforeTrack} vs ${afterTrack}): tracks differ in tool surface; interpret deltas as track-level, not single-variable.`] : []),
  ];

  return {
    summaryVersion: SUMMARY_VERSION,
    mode: isPaired ? "paired-ab" : "single-report",
    crossTrack,
    experienceTargetMs,
    labels: { before: beforeSide?.label ?? null, after: afterSide?.label ?? null },
    reports: {
      before: reportMeta(metaSource(beforeSide, beforeReport, afterReport)),
      after: reportMeta(metaSource(afterSide, afterReport, beforeReport)),
    },
    cases,
    aggregate: {
      before: { label: beforeSide?.label ?? null, ...aggregateBefore },
      ...(isPaired && aggregateAfter ? { after: { label: afterSide?.label ?? null, ...aggregateAfter } } : {}),
      ...(isPaired ? { paired: aggregatePaired } : {}),
    },
    caveats,
  };
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function fmtMs(value) {
  return value == null ? "—" : `${Math.round(value)}ms`;
}

function fmtPct(value) {
  return value == null ? "—" : `${(value * 100).toFixed(1)}%`;
}

function fmtDelta(pct) {
  if (pct == null) return "—";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function fmtNum(value) {
  return value == null ? "—" : typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value);
}

export function renderMarkdown(summary) {
  const lines = [];
  const paired = summary.mode === "paired-ab";
  const beforeLabel = summary.labels.before ?? "before";
  const afterLabel = summary.labels.after ?? (paired ? "after" : null);
  lines.push("# Dual Benchmark Summary");
  lines.push("");
  const before = summary.reports.before;
  const after = summary.reports.after;
  const describe = (report) => report
    ? `${report.track ?? "?"} track · suite \`${report.experiment?.suite ?? "?"}\` · model \`${report.model?.providerId ?? "?"}/${report.model?.modelId ?? "?"}\` · samples/case ${report.experiment?.samplesPerCase ?? "?"} · status \`${report.status ?? "?"}\``
    : "—";
  lines.push(`- Before (\`${beforeLabel}\`): ${describe(before)}`);
  if (paired) lines.push(`- After (\`${afterLabel}\`): ${describe(after)}`);
  lines.push(`- Mode: \`${summary.mode}\`${summary.crossTrack ? " (cross-track)" : ""}`);
  lines.push("");

  const pendingNote = (m) => (m.pendingJudge ? ` (${m.pendingJudge} pending judge)` : "");

  // Per-case table first.
  lines.push("## Per-case");
  lines.push("");
  if (paired) {
    lines.push(`| Case | ${beforeLabel} success | ${afterLabel} success | ${beforeLabel} steps | ${afterLabel} steps | Steps Δ | ${beforeLabel} p50 | ${afterLabel} p50 | p50 Δ | Paired wins | ${beforeLabel} p95 | ${afterLabel} p95 | ${beforeLabel} mean (all) | ${afterLabel} mean (all) |`);
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const row of summary.cases) {
      const b = row.before;
      const a = row.after;
      const p = row.paired;
      lines.push(`| ${row.caseId} | ${fmtPct(b.successRate)} (${b.succeeded}/${b.n})${pendingNote(b)} | ${fmtPct(a.successRate)} (${a.succeeded}/${a.n})${pendingNote(a)} | ${fmtNum(b.meanToolCallCount)} | ${fmtNum(a.meanToolCallCount)} | ${fmtDelta(p?.stepsDeltaPct)} | ${fmtMs(b.p50Ms)} | ${fmtMs(a.p50Ms)} | ${fmtDelta(p?.p50DeltaPct)} | ${p?.afterFasterCount ?? 0}/${p?.bothSucceededCount ?? 0} | ${fmtMs(b.p95Ms)} | ${fmtMs(a.p95Ms)} | ${fmtMs(b.meanMs)} | ${fmtMs(a.meanMs)} |`);
    }
    lines.push("");
    lines.push("### Paired cases detail");
    lines.push("");
    for (const row of summary.cases) {
      const p = row.paired;
      lines.push(`- **${row.caseId}**: both succeeded ${p?.bothSucceededCount ?? 0}, after faster ${p?.afterFasterCount ?? 0}, p50 Δ ${fmtDelta(p?.p50DeltaPct)}${p?.pairs?.length ? `; pairs: ${p.pairs.map((x) => `${x.sample}:${x.beforeSuccess && x.afterSuccess ? `${fmtMs(x.beforeMs)}→${fmtMs(x.afterMs)}` : "failed"}`).join(", ")}` : ""}`);
    }
    lines.push("");
    lines.push("### Failure accounting");
    lines.push("");
    for (const row of summary.cases) {
      const bFails = row.before.failedTrials ?? [];
      const aFails = row.after.failedTrials ?? [];
      if (!bFails.length && !aFails.length) continue;
      if (bFails.length) lines.push(`- **${row.caseId}** ${beforeLabel} failures: ${bFails.map((f) => `sample ${f.sample} (${f.state}, verified=${f.verifiedOk})`).join(", ")}`);
      if (aFails.length) lines.push(`- **${row.caseId}** ${afterLabel} failures: ${aFails.map((f) => `sample ${f.sample} (${f.state}, verified=${f.verifiedOk})`).join(", ")}`);
    }
    lines.push("");
    lines.push("### Agent behavior");
    lines.push("");
    lines.push(`| Case | ${beforeLabel} turns | ${afterLabel} turns | ${beforeLabel} tools | ${afterLabel} tools | ${beforeLabel} skills | ${afterLabel} skills | ${beforeLabel} errors | ${afterLabel} errors | ${beforeLabel} indeterminate | ${afterLabel} indeterminate |`);
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const row of summary.cases) {
      const b = row.before;
      const a = row.after;
      lines.push(`| ${row.caseId} | ${fmtNum(b.meanTurns)} | ${fmtNum(a.meanTurns)} | ${fmtNum(b.meanToolCallCount)} | ${fmtNum(a.meanToolCallCount)} | ${fmtNum(b.meanSkillReadCount)} | ${fmtNum(a.meanSkillReadCount)} | ${b.errorCount} | ${a.errorCount} | ${b.indeterminateCount} | ${a.indeterminateCount} |`);
    }
    lines.push("");
    lines.push("### Mean token usage");
    lines.push("");
    lines.push(`| Case | ${beforeLabel} input | ${afterLabel} input | ${beforeLabel} output | ${afterLabel} output | ${beforeLabel} reasoning | ${afterLabel} reasoning |`);
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const row of summary.cases) {
      const b = row.before.usage;
      const a = row.after.usage;
      lines.push(`| ${row.caseId} | ${fmtNum(b.inputTokens)} | ${fmtNum(a.inputTokens)} | ${fmtNum(b.outputTokens)} | ${fmtNum(a.outputTokens)} | ${fmtNum(b.reasoningTokens)} | ${fmtNum(a.reasoningTokens)} |`);
    }
  } else {
    lines.push("| Case | Success | Within 120s | p50 | p95 | Mean (all) | Mean (ok) | Turns | Tools | Skill reads | Errors | Indeterminate |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const row of summary.cases) {
      const b = row.before;
      lines.push(`| ${row.caseId} | ${fmtPct(b.successRate)} (${b.succeeded}/${b.n})${pendingNote(b)} | ${fmtPct(b.within120sRate)} | ${fmtMs(b.p50Ms)} | ${fmtMs(b.p95Ms)} | ${fmtMs(b.meanMs)} | ${fmtMs(b.successfulMeanMs)} | ${fmtNum(b.meanTurns)} | ${fmtNum(b.meanToolCallCount)} | ${fmtNum(b.meanSkillReadCount)} | ${b.errorCount} | ${b.indeterminateCount} |`);
    }
    const failures = summary.cases.flatMap((row) => (row.before.failedTrials ?? []).map((f) => ({ caseId: row.caseId, ...f })));
    if (failures.length) {
      lines.push("");
      lines.push("### Failure accounting");
      lines.push("");
      for (const f of failures) lines.push(`- **${f.caseId}** sample ${f.sample} (${f.state}, verified=${f.verifiedOk})`);
    }
    lines.push("");
    lines.push("### Mean token usage");
    lines.push("");
    lines.push("| Case | Input | Output | Reasoning |");
    lines.push("| --- | ---: | ---: | ---: |");
    for (const row of summary.cases) {
      const u = row.before.usage;
      lines.push(`| ${row.caseId} | ${fmtNum(u.inputTokens)} | ${fmtNum(u.outputTokens)} | ${fmtNum(u.reasoningTokens)} |`);
    }
  }
  lines.push("");

  // Aggregate.
  lines.push("## Aggregate");
  lines.push("");
  const agg = summary.aggregate;
  const aggregateOfRow = (label, m) => `- **${label}**: success ${fmtPct(m.successRate)} (${m.succeeded}/${m.n}), ${m.pendingJudge ? `pending judge ${m.pendingJudge}, ` : ""}mean steps (ok/all) ${fmtNum(m.successfulMeanToolCallCount)}/${fmtNum(m.meanToolCallCount)}, within 120s ${fmtPct(m.within120sRate)}, successful p50 ${fmtMs(m.p50Ms)}, p95 ${fmtMs(m.p95Ms)}, all-attempts mean ${fmtMs(m.meanMs)}, mean turns ${fmtNum(m.meanTurns)}, mean skill reads ${fmtNum(m.meanSkillReadCount)}, errors ${m.errorCount}, indeterminate ${m.indeterminateCount}, tokens in/out/reasoning ${fmtNum(m.usage.inputTokens)}/${fmtNum(m.usage.outputTokens)}/${fmtNum(m.usage.reasoningTokens)}`;
  lines.push(aggregateOfRow(beforeLabel, agg.before));
  if (agg.after) lines.push(aggregateOfRow(afterLabel, agg.after));
  if (agg.paired) {
    lines.push(`- **Paired**: both succeeded ${agg.paired.bothSucceededCount}, fewer steps ${agg.paired.afterFewerStepsCount}/${agg.paired.bothSucceededCount} (steps Δ ${fmtDelta(agg.paired.stepsDeltaPct)}), after faster ${agg.paired.afterFasterCount}, before faster ${agg.paired.beforeFasterCount}, ties ${agg.paired.ties}, win rate ${fmtPct(agg.paired.pairedWinRate)}, p50 Δ ${fmtDelta(agg.paired.p50DeltaPct)}, success rate Δ ${agg.paired.successRateDelta == null ? "—" : `${(agg.paired.successRateDelta * 100).toFixed(1)}pt`}`);
  }
  lines.push("");

  lines.push("## Caveats");
  lines.push("");
  for (const caveat of summary.caveats) lines.push(`- ${caveat}`);
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

export function runSummarizer(options) {
  const { report, before, after, labelBefore, labelAfter, format } = options;
  if (!report && !(before && after)) {
    throw new Error("Provide --report=<file> or both --before=<file> and --after=<file>; use --help");
  }
  const reportBefore = before ? loadReport(before) : (report ? loadReport(report) : null);
  const reportAfter = after ? loadReport(after) : null;
  const summary = summarizeBenchmark({ before: reportBefore, after: reportAfter, labelBefore, labelAfter });
  const output = format === "json" ? `${JSON.stringify(summary, null, 2)}\n` : renderMarkdown(summary);
  return { summary, output };
}

/** Main entry: accepts raw argv (flags like --report=) OR an options object. */
export function main(argv = process.argv.slice(2)) {
  const options = Array.isArray(argv) ? parseSummarizerArgs(argv) : { ...argv };
  if (options.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  if (options.report && !path.isAbsolute(options.report)) {
    // In-process callers may pass relative paths; the CLI already resolves them.
    options.report = path.resolve(options.report);
  }
  if (options.before && !path.isAbsolute(options.before)) options.before = path.resolve(options.before);
  if (options.after && !path.isAbsolute(options.after)) options.after = path.resolve(options.after);
  if (options.out && !path.isAbsolute(options.out)) options.out = path.resolve(options.out);
  const { output } = runSummarizer(options);
  if (options.out) {
    fs.mkdirSync(path.dirname(options.out), { recursive: true });
    fs.writeFileSync(options.out, output, "utf8");
    console.error(`Wrote summary to ${options.out}`);
  } else {
    process.stdout.write(output);
  }
  return 0;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
