import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseSkillManifest, type SkillBundleManifest } from "./bundle.js";

const require = createRequire(import.meta.url);

function resolveCliPackageRoot(): string {
  return dirname(require.resolve("@arcanedesk-cli/cli/package.json"));
}

export const CLI_PACKAGE_ROOT = resolveCliPackageRoot();
export const SKILLS_BASELINE_DIRECTORY = join(CLI_PACKAGE_ROOT, "dist", "skills-baseline");
export const CLI_PACKAGE_JSON_PATH = join(CLI_PACKAGE_ROOT, "package.json");

export interface BaselineSkillsBundle {
  manifest: SkillBundleManifest;
  manifestBytes: Buffer;
  bundle: Buffer;
}

export async function readBaselineManifest(): Promise<SkillBundleManifest> {
  const bytes = await readFile(join(SKILLS_BASELINE_DIRECTORY, "manifest.json"));
  return parseSkillManifest(bytes.toString("utf8"));
}

export async function readBaselineBundle(): Promise<BaselineSkillsBundle> {
  const manifestBytes = await readFile(join(SKILLS_BASELINE_DIRECTORY, "manifest.json"));
  const manifest = parseSkillManifest(manifestBytes.toString("utf8"));
  const bundle = await readFile(join(SKILLS_BASELINE_DIRECTORY, "bundle.tar.gz"));
  return { manifest, manifestBytes, bundle };
}

let cachedCliVersion: string | undefined;

export function readCliVersion(): string {
  if (cachedCliVersion !== undefined) return cachedCliVersion;
  const raw = readFileSync(CLI_PACKAGE_JSON_PATH, "utf8");
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== "string" || !/^\d+\.\d+\.\d+$/.test(parsed.version)) {
    throw new Error("packages/fvtt-cli/package.json has no valid version");
  }
  cachedCliVersion = parsed.version;
  return parsed.version;
}