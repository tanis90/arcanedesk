import { CliError } from "../errors.js";

export const TERMINAL_JOB_STATES = [
  "succeeded",
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "aborted",
  "indeterminate",
  "done",
  "rejected",
  "error",
] as const;

const TERMINAL_JOB_STATE_SET = new Set<string>(TERMINAL_JOB_STATES);

export function jobPhaseOf(value: unknown): string {
  if (!value || typeof value !== "object") return "unknown";
  const record = value as Record<string, unknown>;
  for (const candidate of [record.phase, record.status, record.state]) {
    if (typeof candidate !== "string") continue;
    const normalized = candidate.trim();
    if (normalized && normalized.toLowerCase() !== "unknown") return normalized;
  }
  return "unknown";
}

export function isTerminalJob(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.terminal === true) return true;
  return TERMINAL_JOB_STATE_SET.has(jobPhaseOf(value).toLowerCase());
}

export function isIndeterminateJob(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.indeterminate === true || jobPhaseOf(value).toLowerCase() === "indeterminate";
}

export function assertJobDeterminate(value: unknown): void {
  if (!isIndeterminateJob(value)) return;
  throw new CliError(
    "JOB_INDETERMINATE",
    "The lobby page navigated, reloaded, or crashed; the job result is indeterminate and was not replayed",
    value,
    { retry: false }
  );
}

export interface JobStatusProjection {
  jobId: string | null;
  status: string;
  terminal: boolean;
  progress: unknown;
  currentItem: unknown;
  failureCount: number;
  failureSample: unknown[];
  startedAt: unknown;
  endedAt: unknown;
  elapsedMs: unknown;
}

export function projectJobStatus(value: unknown): JobStatusProjection {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const failures = Array.isArray(record.failures) ? record.failures : [];
  const progress = record.progress ?? null;
  const failureCount =
    typeof record.failureCount === "number" ? record.failureCount : failures.length;
  const currentItem =
    record.currentItem
    ?? (progress && typeof progress === "object"
      ? (progress as Record<string, unknown>).currentName ?? null
      : null);
  const startedAt = record.startedAt ?? null;
  const endedAt = record.endedAt ?? null;
  let elapsedMs = record.elapsedMs ?? null;
  if (
    elapsedMs === null
    && typeof startedAt === "number"
    && typeof endedAt === "number"
  ) {
    elapsedMs = endedAt - startedAt;
  }
  return {
    jobId: typeof record.jobId === "string" ? record.jobId : null,
    status: jobPhaseOf(record),
    terminal: isTerminalJob(record),
    progress,
    currentItem,
    failureCount,
    failureSample: failures.slice(0, 5),
    startedAt,
    endedAt,
    elapsedMs,
  };
}

export interface StatusCaller {
  call<T = unknown>(
    action: string,
    args?: Record<string, unknown>,
    options?: { timeoutMs?: number }
  ): Promise<T>;
}

export interface WaitForJobOptions {
  waitSeconds: number;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WaitedJob {
  status: unknown;
  projection: JobStatusProjection;
  timedOut: boolean;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(1, ms)));
}

export async function waitForJobStatus(
  client: StatusCaller,
  jobId: string,
  options: WaitForJobOptions
): Promise<WaitedJob> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const pollMs = options.pollMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 30000;
  const deadline = now() + options.waitSeconds * 1000;

  for (;;) {
    const status = await client.call<unknown>(
      "lobbyImportStatus",
      { jobId },
      { timeoutMs }
    );
    assertJobDeterminate(status);
    const terminal = isTerminalJob(status);
    const current = now();
    if (terminal) {
      return { status, projection: projectJobStatus(status), timedOut: false };
    }
    if (current >= deadline) {
      return { status, projection: projectJobStatus(status), timedOut: true };
    }
    await sleep(Math.max(1, Math.min(pollMs, deadline - current)));
  }
}