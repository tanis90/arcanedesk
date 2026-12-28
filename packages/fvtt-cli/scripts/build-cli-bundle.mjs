#!/usr/bin/env node
// Bundle the CLI and its internal SDK dependency into dist/cli.js.
// tsc output stays in place for declarations and repository tests; this final
// step replaces only the executable entry so the published tarball has no
// runtime dependency on @arcanedesk/foundry-sdk.

import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(scriptDir, "..");
const distDir = path.join(packageDir, "dist");
const outfile = path.join(distDir, "cli.js");
const chunksDir = path.join(distDir, "chunks");
const monsterIndexPath = path.resolve(scriptDir, "../../monster-5etools/data/monster-index.json");
const monsterIndexCompact = JSON.stringify(JSON.parse(readFileSync(monsterIndexPath, "utf8")));
const contentIndexPath = path.resolve(scriptDir, "../../content-5etools/data/content-index.json");

const define = {
  __ARCANEDESK_MONSTER_INDEX_JSON__: JSON.stringify(monsterIndexCompact),
};
if (existsSync(contentIndexPath)) {
  const parsedContentIndex = JSON.parse(readFileSync(contentIndexPath, "utf8"));
  define.__ARCANEDESK_CONTENT_INDEX_JSON__ = JSON.stringify(JSON.stringify(parsedContentIndex));
}

const lazyClassicLevelPlugin = {
  name: "lazy-classic-level",
  setup(b) {
    b.onResolve({ filter: /^classic-level$/ }, () => ({
      path: "classic-level",
      namespace: "lazy-classic-level",
    }));
    b.onLoad({ filter: /.*/, namespace: "lazy-classic-level" }, () => ({
      contents: [
        'import { createRequire } from "node:module";',
        "let CachedClassicLevel;",
        "export class ClassicLevel {",
        "  constructor(...args) {",
        "    if (!CachedClassicLevel) {",
        '      const req = createRequire(import.meta.url);',
        '      ({ ClassicLevel: CachedClassicLevel } = req("classic-level"));',
        "    }",
        "    return new CachedClassicLevel(...args);",
        "  }",
        "}",
      ].join("\n"),
      loader: "js",
    }));
  },
};

rmSync(chunksDir, { recursive: true, force: true });

await build({
  absWorkingDir: packageDir,
  entryPoints: [path.join(packageDir, "src", "cli.ts")],
  outdir: distDir,
  entryNames: "[name]",
  chunkNames: "chunks/[name]-[hash]",
  splitting: true,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["commander"],
  plugins: [lazyClassicLevelPlugin],
  define,
  logLevel: "info",
});

rmSync(`${outfile}.map`, { force: true });
chmodSync(outfile, 0o755);