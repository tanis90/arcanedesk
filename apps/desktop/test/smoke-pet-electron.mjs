import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const fixture = fileURLToPath(new URL("./fixtures/pet-electron-smoke.cjs", import.meta.url));
const result = spawnSync(require("electron"), [fixture, ...process.argv.slice(2)], {
  env,
  encoding: "utf8",
  windowsHide: true,
  timeout: Number(process.env.ARCANE_SMOKE_TIMEOUT_MS ?? 120000),
});
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
if (result.error) console.error(result.error);
process.exitCode = result.status === 0 && result.stdout?.includes("PASS pet electron:") ? 0 : 1;
