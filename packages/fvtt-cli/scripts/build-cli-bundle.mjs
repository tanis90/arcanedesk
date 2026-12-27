#!/usr/bin/env node
// Bundle the CLI and its internal SDK dependency into dist/cli.js.
// tsc output stays in place for declarations and repository tests; this final
// step replaces only the executable entry so the published tarball has no
// runtime dependency on @arcanedesk/foundry-sdk.

import { chmodSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(packageDir, "dist", "cli.js");
const monsterIndexPath = path.resolve(packageDir, "..", "monster-5etools", "data", "monster-index.json");
const monsterIndexJson = readFileSync(monsterIndexPath, "utf8");

await build({
  absWorkingDir: packageDir,
  entryPoints: [path.join(packageDir, "src", "cli.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["commander"],
  define: {
    __ARCANEDESK_MONSTER_INDEX__: monsterIndexJson,
  },
  logLevel: "info",
});

rmSync(`${outfile}.map`, { force: true });
chmodSync(outfile, 0o755);