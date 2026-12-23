import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const profileArg = args[0];
if (!profileArg || profileArg.startsWith("--")) {
  throw new Error("Usage: node smoke-agent-experience-real-model.mjs <configured-userData> [report.json] [--mixed] [--mixed-samples=N] [--provider=<id>] [--model=<id>]");
}
let reportArg = null;
const passedFlags = [];
const allowedFlags = new Set(["--model", "--provider", "--mixed", "--mixed-samples", "--task-timeout-ms", "--run-id", "--foundry-url", "--world"]);
for (const arg of args.slice(1)) {
  if (!arg.startsWith("--")) {
    if (reportArg) throw new Error(`Unexpected positional argument: ${arg}`);
    reportArg = arg;
    continue;
  }
  const name = arg.split("=", 1)[0];
  if (!allowedFlags.has(name)) throw new Error(`Unsupported flag: ${arg}`);
  passedFlags.push(arg);
}
const profile = path.resolve(profileArg);
if (!existsSync(path.join(profile, "config", "providers.json"))) {
  throw new Error(`Configured userData profile not found: ${profile}`);
}
const repoRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const report = reportArg
  ? path.resolve(reportArg)
  : path.join(mkdtempSync(path.join(tmpdir(), "arcane-agent-experience-real-report-")), "real-model-report.json");
if (report === repoRoot || report.startsWith(`${repoRoot}${path.sep}`)) {
  throw new Error(`report path must be outside the repository: ${report}`);
}
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const mixedRequested = passedFlags.includes("--mixed") || passedFlags.some((flag) => flag.startsWith("--mixed-samples="));
const defaultTimeout = mixedRequested ? 1800000 : 420000;
const timeout = Number(process.env.ARCANE_SMOKE_TIMEOUT_MS ?? defaultTimeout);
if (!Number.isFinite(timeout) || timeout < 10000) throw new Error(`Invalid timeout: ${timeout}`);
const result = spawnSync(require("electron"), [
  fileURLToPath(new URL("./fixtures/agent-experience-real-model.cjs", import.meta.url)),
  `--profile=${profile}`,
  `--report=${report}`,
  ...passedFlags,
], { env, encoding: "utf8", windowsHide: true, timeout });
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
if (result.error) console.error(result.error);
console.log(`agent-experience real-model report: ${report}`);
process.exitCode = result.status === 0 && result.stdout?.includes("PASS agent experience real model:") ? 0 : 1;
