import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const SKILLS_HOME_ENV = "ARCANE_FVTT_SKILL_HOME";

export function resolveSkillsDirectory(
  env: Record<string, string | undefined> = process.env
): string {
  const override = env[SKILLS_HOME_ENV]?.trim();
  return override ? resolve(override) : join(homedir(), ".arcane-fvtt", "skills");
}
