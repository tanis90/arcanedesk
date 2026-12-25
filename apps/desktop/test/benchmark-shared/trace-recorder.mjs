// Shared per-trial trace recorder + `arcane.dual-bench.v1` report builder.
// Consumed by both the Desk App Headless Runner and the CLI External-Agent
// Runner. It subscribes to a Pi `session` event stream, records per-trial
// metrics, appends redacted JSONL events to `agent-trace.jsonl`, and emits a
// trial object matching the shared report schema.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { redactSecrets } from "./cdp-target.mjs";

export const REPORT_SCHEMA = "arcane.dual-bench.v1";
export const DEFAULT_EXPERIENCE_TARGET_MS = 120_000;

const SKILL_FILE_PATTERN = /(?:^|[\\/])(SKILL\.md|references[\\/][^\\/]+\.md)$/i;

function scrub(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrub(item);
    return out;
  }
  return value;
}

function appendLineSafe(file, line) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, `${line}\n`); }
  catch { /* best effort: a trace write must never break a trial */ }
}

function normalizePath(value) {
  return String(value ?? "").replace(/\\/g, "/");
}

function normalizeUsage(raw) {
  const usage = raw && typeof raw === "object" ? raw : {};
  const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  return {
    inputTokens: number(usage.input ?? usage.inputTokens ?? 0),
    cacheReadTokens: number(usage.cacheRead ?? usage.cacheReadTokens ?? 0),
    outputTokens: number(usage.output ?? usage.outputTokens ?? 0),
    reasoningTokens: number(usage.reasoning ?? usage.reasoningTokens ?? 0),
  };
}

function extractSkillPath(args) {
  if (!args || typeof args !== "object") return null;
  const candidate = args.path ?? args.file_path ?? args.filePath ?? args.target ?? null;
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  return SKILL_FILE_PATTERN.test(candidate) ? normalizePath(candidate) : null;
}

function toolStatus(result) {
  const details = result?.details && typeof result.details === "object" ? result.details : null;
  return {
    status: details?.status ?? null,
    code: details?.code ?? null,
  };
}

/**
 * Create a recorder bound to one trial. Events are written to `tracePath`
 * (typically `<trialDir>/agent-trace.jsonl`), truncated at creation so each
 * trial has an unambiguous trace.
 *
 * @param {{ tracePath?: string | null, experienceTargetMs?: number }} [options]
 */
export function createTrialTraceRecorder({ tracePath = null, experienceTargetMs = DEFAULT_EXPERIENCE_TARGET_MS } = {}) {
  const started = performance.now();
  const startedAt = started;
  const startedEpoch = Date.now();
  let sequence = 0;
  let thinkingBlocks = 0;
  let assistantTurns = 0;
  let thinking = false;
  const toolCalls = [];
  const skillReads = new Set();
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 };

  if (tracePath) {
    try { fs.mkdirSync(path.dirname(tracePath), { recursive: true }); fs.writeFileSync(tracePath, ""); }
    catch { /* best effort */ }
  }

  /** Record a single Pi session event. Safe to pass any event object. */
  function record(event) {
    if (!event || typeof event !== "object") return;
    let data = null;
    if (event.type === "agent_start") {
      thinking = true;
    } else if (event.type === "tool_execution_start") {
      thinking = false;
      const start = performance.now();
      const call = {
        name: event.toolName ?? "unknown",
        callId: event.toolCallId ?? null,
        ms: null,
        isError: null,
        status: null,
        code: null,
        resultBytes: 0,
        startedAt: start,
        skillPath: extractSkillPath(event.args),
      };
      if (call.skillPath) skillReads.add(call.skillPath);
      toolCalls.push(call);
      data = { toolCallId: call.callId, toolName: call.name, args: event.args };
    } else if (event.type === "tool_execution_end") {
      thinking = true;
      const call = [...toolCalls].reverse().find((item) => item.callId === event.toolCallId && item.ms === null) ?? null;
      const { status, code } = toolStatus(event.result);
      const resultBytes = Buffer.byteLength(JSON.stringify(event.result ?? null));
      if (call) {
        call.ms = performance.now() - call.startedAt;
        call.isError = Boolean(event.isError);
        call.status = status;
        call.code = code;
        call.resultBytes = resultBytes;
      }
      data = { toolCallId: event.toolCallId ?? null, toolName: event.toolName ?? call?.name ?? "unknown",
        isError: Boolean(event.isError), result: event.result };
    } else if (event.type === "message_end") {
      const message = event.message;
      if (message?.role === "assistant") {
        assistantTurns += 1;
        if (message.usage) {
          const normalized = normalizeUsage(message.usage);
          usage.inputTokens += normalized.inputTokens;
          usage.cacheReadTokens += normalized.cacheReadTokens;
          usage.outputTokens += normalized.outputTokens;
          usage.reasoningTokens += normalized.reasoningTokens;
        }
        thinkingBlocks += (Array.isArray(message.content) ? message.content : [])
          .filter((part) => part?.type === "thinking" && part.thinking).length;
        thinking = message.stopReason === "error" || message.stopReason === "aborted";
      }
      data = { message };
    } else if (event.type === "agent_end") {
      thinking = false;
    } else if (event.type === "tool_execution_update" || event.type === "message_update") {
      data = { type: event.type };
    } else {
      return;
    }
    if (tracePath) {
      appendLineSafe(tracePath, JSON.stringify({
        sequence: sequence++,
        elapsedMs: performance.now() - started,
        type: event.type,
        ...scrub(data),
      }));
    }
  }

  /** Attach to a Pi session. Returns an unsubscribe function. */
  function attach(session) {
    if (!session || typeof session.subscribe !== "function") throw new Error("trace recorder requires a session.subscribe");
    return session.subscribe((event) => {
      try { record(event); } catch { /* trace failures must not break the session */ }
    });
  }

  /** Return the trial metrics captured so far (or finalize after `finish`). */
  function summary({ ms } = {}) {
    const elapsed = Number.isFinite(ms) ? ms : performance.now() - started;
    const calls = toolCalls.map(({ startedAt: _started, skillPath: _skillPath, ...rest }) => ({
      ...rest,
      ms: rest.ms == null ? null : Number(rest.ms.toFixed(2)),
    }));
    const errorCount = calls.filter((call) => call.isError === true).length;
    const indeterminateCount = calls.filter((call) => call.status === "indeterminate").length;
    const traceSha256 = tracePath && fs.existsSync(tracePath)
      ? crypto.createHash("sha256").update(fs.readFileSync(tracePath)).digest("hex")
      : null;
    return {
      type: "trial",
      track: "app",
      state: "returned",
      ms: elapsed,
      withinExperienceTarget: elapsed <= experienceTargetMs,
      turns: assistantTurns,
      toolCalls: calls,
      skillReads: [...skillReads],
      errorCount,
      indeterminateCount,
      usage: { ...usage },
      tracePath,
      traceSha256,
      thinkingBlocks,
      startedAt: new Date(startedEpoch).toISOString(),
      finishedAt: new Date().toISOString(),
    };
  }

  return {
    record,
    attach,
    summary,
    get experienceTargetMs() { return experienceTargetMs; },
    get tracePath() { return tracePath; },
  };
}

/** Aggregate a trial-level usage/report summary across trials (helper for CLI runners). */
export function summarizeTrials(trials = []) {
  const list = Array.isArray(trials) ? trials : [];
  const sum = (selector) => list.reduce((total, trial) => total + (Number(selector(trial)) || 0), 0);
  const succeeded = list.filter((trial) => trial?.success === true);
  return {
    total: list.length,
    succeeded: succeeded.length,
    // Declarative Smart-Judge trials await an offline judge: success === null and
    // verified.mode === "smart-judge" (kept separate from deterministic success).
    pendingJudge: list.filter((trial) => trial?.success === null && trial?.verified?.mode === "smart-judge").length,
    withinExperienceTarget: list.filter((trial) => trial?.withinExperienceTarget === true).length,
    paused: list.filter((trial) => trial?.state === "paused").length,
    totalMs: sum((trial) => trial?.ms),
    meanMs: list.length ? Math.round(sum((trial) => trial?.ms) / list.length) : 0,
    usage: {
      inputTokens: sum((trial) => trial?.usage?.inputTokens),
      cacheReadTokens: sum((trial) => trial?.usage?.cacheReadTokens),
      outputTokens: sum((trial) => trial?.usage?.outputTokens),
      reasoningTokens: sum((trial) => trial?.usage?.reasoningTokens),
    },
    turns: sum((trial) => trial?.turns),
    toolCalls: sum((trial) => Array.isArray(trial?.toolCalls) ? trial.toolCalls.length : 0),
    errorCount: sum((trial) => trial?.errorCount),
    indeterminateCount: sum((trial) => trial?.indeterminateCount),
    skillReads: [...new Set(list.flatMap((trial) => Array.isArray(trial?.skillReads) ? trial.skillReads : []))],
  };
}

/**
 * Build an `arcane.dual-bench.v1` report object from the loose pieces both
 * runners collect. Extra keys on `extra` are preserved for runner-specific
 * metadata (e.g. `analysis`, `notes`).
 */
export function buildBenchmarkReport({
  runId,
  track = "app",
  startedAt = new Date().toISOString(),
  finishedAt = null,
  status = "completed",
  model = {},
  target = {},
  experiment = {},
  trials = [],
  ...extra
} = {}) {
  if (track !== "app" && track !== "cli") throw new Error(`Unknown benchmark track: ${track}`);
  const allowedStatus = ["completed", "paused", "failed", "dry_run"];
  if (!allowedStatus.includes(status)) throw new Error(`Unknown benchmark status: ${status}`);
  const report = {
    schema: REPORT_SCHEMA,
    runId,
    track,
    startedAt,
    finishedAt: finishedAt ?? new Date().toISOString(),
    status,
    model: {
      providerId: model.providerId ?? null,
      modelId: model.modelId ?? null,
      baseUrl: model.baseUrl ?? null,
      thinking: model.thinking ?? null,
    },
    target: {
      url: target.url ?? null,
      cdpPort: target.cdpPort ?? null,
      profile: target.profile ?? null,
      worldId: target.worldId ?? null,
    },
    experiment: {
      suite: experiment.suite ?? null,
      cases: Array.isArray(experiment.cases) ? experiment.cases : [],
      arms: Array.isArray(experiment.arms) ? experiment.arms : [],
      samplesPerCase: experiment.samplesPerCase ?? 1,
      taskTimeoutMs: experiment.taskTimeoutMs ?? 180_000,
      experienceTargetMs: experiment.experienceTargetMs ?? DEFAULT_EXPERIENCE_TARGET_MS,
      commit: experiment.commit ?? null,
      inputs: experiment.inputs ?? {},
      ...Object.fromEntries(Object.entries(experiment).filter(([key]) => ![
        "suite", "cases", "arms", "samplesPerCase", "taskTimeoutMs", "experienceTargetMs", "commit", "inputs",
      ].includes(key))),
    },
    trials: Array.isArray(trials) ? trials : [],
    ...extra,
  };
  return scrub(report);
}

/** Compute a SHA-256 hex digest for a string or Buffer, or null when missing. */
export function sha256Hex(value) {
  if (value == null) return null;
  return crypto.createHash("sha256").update(typeof value === "string" ? Buffer.from(value, "utf8") : value).digest("hex");
}

export { redactSecrets };
