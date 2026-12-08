import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parseSkillManifest, type SkillBundleManifest } from "./bundle.js";

export const SKILLS_BASELINE_DIRECTORY_URL = new URL("../skills-baseline/", import.meta.url);
export const CLI_PACKAGE_JSON_URL = new URL("../../package.json", import.meta.url);

export interface BaselineSkillsBundle {
  manifest: SkillBundleManifest;
  manifestBytes: Buffer;
  bundle: Buffer;
}

export async function readBaselineManifest(): Promise<SkillBundleManifest> {
  const bytes = await readFile(new URL("manifest.json", SKILLS_BASELINE_DIRECTORY_URL));
  return parseSkillManifest(bytes.toString("utf8"));
}

export async function readBaselineBundle(): Promise<BaselineSkillsBundle> {
  const manifestBytes = await readFile(new URL("manifest.json", SKILLS_BASELINE_DIRECTORY_URL));
  const manifest = parseSkillManifest(manifestBytes.toString("utf8"));
  const bundle = await readFile(new URL("bundle.tar.gz", SKILLS_BASELINE_DIRECTORY_URL));
  return { manifest, manifestBytes, bundle };
}

let cachedCliVersion: string | undefined;

export function readCliVersion(): string {
  if (cachedCliVersion !== undefined) return cachedCliVersion;
  const raw = readFileSync(CLI_PACKAGE_JSON_URL, "utf8");
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== "string" || !/^\d+\.\d+\.\d+$/.test(parsed.version)) {
    throw new Error("packages/fvtt-cli/package.json has no valid version");
  }
  cachedCliVersion = parsed.version;
  return parsed.version;
}