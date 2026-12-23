import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const repoRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const outsideRepo = (target, label) => {
  const resolved = path.resolve(target);
  if (resolved === repoRoot || resolved.startsWith(`${repoRoot}${path.sep}`)) {
    throw new Error(`${label} must be outside the repository: ${resolved}`);
  }
  return resolved;
};

const reportDir = outsideRepo(
  process.argv.find((arg) => arg.startsWith("--report-dir="))?.slice("--report-dir=".length)
    ?? mkdtempSync(path.join(tmpdir(), "arcane-agent-experience-report-")),
  "report directory",
);
const scratch = outsideRepo(
  process.argv.find((arg) => arg.startsWith("--smoke-root="))?.slice("--smoke-root=".length)
    ?? path.join(reportDir, "userdata"),
  "smoke root",
);

const child = spawn(require("electron"), [
  fileURLToPath(new URL("./fixtures/agent-experience-smoke.cjs", import.meta.url)),
  `--report-dir=${reportDir}`,
  `--smoke-root=${scratch}`,
], { env, windowsHide: true, timeout: Number(process.env.ARCANE_SMOKE_TIMEOUT_MS ?? 900000) });
let stdout = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", chunk => { stdout += chunk; process.stdout.write(chunk); });
child.stderr.pipe(process.stderr);
const result = await new Promise(resolve => {
  child.once("error", error => resolve({ error }));
  child.once("close", (status, signal) => resolve({ status, signal }));
});
if (result.error) console.error(result.error);
console.log(`agent-experience report directory: ${reportDir}`);
process.exitCode = result.status === 0 && stdout.includes("PASS agent experience:") ? 0 : 1;
