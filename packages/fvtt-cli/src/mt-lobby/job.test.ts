import { describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import {
  TERMINAL_JOB_STATES,
  isTerminalJob,
  jobPhaseOf,
  projectJobStatus,
  waitForJobStatus,
  type StatusCaller,
} from "./job.js";

describe("job phase helpers", () => {
  it("prefers phase over status and skips unknown", () => {
    expect(jobPhaseOf({ phase: "running", status: "unknown" })).toBe("running");
    expect(jobPhaseOf({ phase: "unknown", status: "cancelling" })).toBe("cancelling");
    expect(jobPhaseOf({})).toBe("unknown");
    expect(jobPhaseOf(null)).toBe("unknown");
  });

  it("treats every desktop terminal state as terminal", () => {
    for (const phase of TERMINAL_JOB_STATES) {
      expect(isTerminalJob({ phase })).toBe(true);
    }
    expect(isTerminalJob({ phase: "running" })).toBe(false);
    expect(isTerminalJob({ phase: "custom", terminal: true })).toBe(true);
  });
});

describe("projectJobStatus", () => {
  it("projects a terminal snapshot with a bounded failure sample", () => {
    const failures = Array.from({ length: 60 }, (_, index) => ({ id: index }));
    const projection = projectJobStatus({
      jobId: "job-1",
      phase: "failed",
      status: "failed",
      terminal: true,
      progress: { done: 10, total: 60 },
      currentItem: "Entry 10",
      failureCount: 60,
      failures,
      startedAt: 100,
      endedAt: 160,
      elapsedMs: 60,
      report: { failures },
    });
    expect(projection).toMatchObject({
      jobId: "job-1",
      status: "failed",
      terminal: true,
      progress: { done: 10, total: 60 },
      currentItem: "Entry 10",
      failureCount: 60,
      startedAt: 100,
      endedAt: 160,
      elapsedMs: 60,
    });
    expect(projection.failureSample).toHaveLength(5);
    expect(projection).not.toHaveProperty("report");
  });

  it("derives elapsed time and current item from progress", () => {
    const projection = projectJobStatus({
      jobId: "job-2",
      phase: "running",
      progress: { done: 1, total: 3, currentName: "Preparing" },
      startedAt: 10,
      elapsedMs: null,
    });
    expect(projection.currentItem).toBe("Preparing");
    expect(projection.terminal).toBe(false);
  });
});

describe("waitForJobStatus", () => {
  it("polls until a terminal state using the injected clock", async () => {
    let time = 0;
    const statuses: unknown[] = [
      { jobId: "job-1", phase: "running" },
      { jobId: "job-1", phase: "running" },
      { jobId: "job-1", phase: "succeeded", terminal: true },
    ];
    const client: StatusCaller = {
      async call<T>(): Promise<T> {
        return statuses.shift() as T;
      },
    };
    const sleeps: number[] = [];
    const result = await waitForJobStatus(client, "job-1", {
      waitSeconds: 5,
      pollMs: 500,
      now: () => time,
      sleep: async ms => {
        sleeps.push(ms);
        time += ms;
      },
    });
    expect(result.timedOut).toBe(false);
    expect(result.projection.status).toBe("succeeded");
    expect(sleeps).toEqual([500, 500]);
  });

  it("returns the current snapshot when the wait budget expires", async () => {
    let time = 0;
    const client: StatusCaller = {
      async call<T>(): Promise<T> {
        return { jobId: "job-1", phase: "running", progress: { done: 1 } } as T;
      },
    };
    const result = await waitForJobStatus(client, "job-1", {
      waitSeconds: 1,
      pollMs: 500,
      now: () => time,
      sleep: async ms => {
        time += ms;
      },
    });
    expect(result.timedOut).toBe(true);
    expect(result.projection.status).toBe("running");
  });

  it("reports JOB_INDETERMINATE for an indeterminate service status", async () => {
    const client: StatusCaller = {
      async call<T>(): Promise<T> {
        return { jobId: "job-1", phase: "indeterminate" } as T;
      },
    };
    await expect(
      waitForJobStatus(client, "job-1", {
        waitSeconds: 5,
        now: () => 0,
        sleep: async () => undefined,
      })
    ).rejects.toMatchObject({ code: "JOB_INDETERMINATE" });
  });
});

describe("CliError retry flag", () => {
  it("stays false when thrown by an indeterminate status", async () => {
    const client: StatusCaller = {
      async call<T>(): Promise<T> {
        return { jobId: "job-1", indeterminate: true } as T;
      },
    };
    try {
      await waitForJobStatus(client, "job-1", {
        waitSeconds: 5,
        now: () => 0,
        sleep: async () => undefined,
      });
      throw new Error("expected a rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).retry).toBe(false);
    }
  });
});