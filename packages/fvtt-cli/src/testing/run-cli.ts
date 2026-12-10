import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PROFILE_OVERRIDES_ENV } from "../page-profile.js";
import { FakeCdpServer, type FakeTargetSpec } from "./fake-cdp-server.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

export interface RunCliOptions {
  port: number;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

export interface RunCliResult {
  code: number;
  stdout: string;
  stderr: string;
  json: any;
}

export async function runCli(args: string[], options: RunCliOptions): Promise<RunCliResult> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("ARCANE_FVTT_")) continue;
    if (value !== undefined) env[key] = value;
  }
  env[PROFILE_OVERRIDES_ENV] = JSON.stringify({
    [`http://127.0.0.1:${options.port}/`]: "mtcompat",
  });
  Object.assign(env, options.env ?? {});

  const child = spawn(
    process.execPath,
    [
      cliPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(options.port),
      ...args,
    ],
    {
      cwd: options.cwd ?? process.cwd(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }
  );

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", chunk => stdoutChunks.push(Buffer.from(chunk)));
  child.stderr.on("data", chunk => stderrChunks.push(Buffer.from(chunk)));
  child.stdin.end(options.stdin ?? "");

  const timeoutMs = options.timeoutMs ?? 30000;
  const code = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      stderrChunks.push(Buffer.from(`CLI timed out after ${timeoutMs}ms\n`));
      child.kill("SIGKILL");
    }, timeoutMs);

    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", exitCode => {
      clearTimeout(timer);
      resolve(exitCode ?? 124);
    });
  });

  const stdout = Buffer.concat(stdoutChunks).toString("utf8");
  const stderr = Buffer.concat(stderrChunks).toString("utf8");
  let json: any = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = null;
  }

  return { code, stdout, stderr, json };
}

export async function withFakeCdp(
  targets: FakeTargetSpec[],
  fn: (server: FakeCdpServer) => Promise<void>
): Promise<void> {
  const server = await FakeCdpServer.start(targets);
  try {
    await fn(server);
  } finally {
    await server.close();
  }
}