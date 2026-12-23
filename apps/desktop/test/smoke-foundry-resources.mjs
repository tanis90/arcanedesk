import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const result = spawnSync(require("electron"), [fileURLToPath(new URL("./fixtures/foundry-resources-smoke.cjs", import.meta.url))],
  { env, stdio: "inherit", windowsHide: true, timeout: Number(process.env.ARCANE_SMOKE_TIMEOUT_MS ?? 45000) });
if (result.error) console.error(result.error);
process.exitCode = result.status ?? 1;
