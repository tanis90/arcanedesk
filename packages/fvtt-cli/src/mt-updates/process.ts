import { spawn } from "node:child_process";

const MAX_CAPTURE_BYTES = 1024 * 1024;
export const DEFAULT_PROCESS_TIMEOUT_MS = 10 * 60_000;

export interface ProcessCapture {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface RunCapturedOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export function truncateOutput(text: string, limit = 2000): string {
  if (text.length <= limit) return text;
  return `…${text.slice(text.length - limit)}`;
}

export function runCaptured(
  file: string,
  args: string[],
  options: RunCapturedOptions = {}
): Promise<ProcessCapture> {
  return new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(file, args, {
      shell: false,
      windowsHide: true,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS);
    timer.unref();

    const finish = (capture: ProcessCapture): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(capture);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CAPTURE_BYTES) return;
      stdout.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_CAPTURE_BYTES) return;
      stderr.push(chunk);
      stderrBytes += chunk.length;
    });
    child.once("error", error => {
      finish({
        code: null,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        error: error.message,
      });
    });
    child.once("close", code => {
      const capture: ProcessCapture = {
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (timedOut) {
        finish({
          ...capture,
          error: `process timed out after ${options.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS}ms`,
        });
        return;
      }
      finish(capture);
    });
  });
}