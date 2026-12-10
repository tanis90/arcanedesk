import { CliError } from "../errors.js";
import { readBaselineBundle } from "./baseline.js";
import { verifySkillsBundle } from "./bundle.js";

export interface SkillListEntry {
  name: string;
  description: string;
  requiresCli: string;
  revision: number;
}

export interface SkillListData {
  revision: number;
  minCliVersion: string;
  skills: SkillListEntry[];
}

export interface ParsedSkillFrontmatter {
  name: string;
  description: string;
  requiresCli: string;
}

export function parseSkillFrontmatter(text: string): ParsedSkillFrontmatter {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    throw new CliError("SKILL_BUNDLE_INVALID", "SKILL.md is missing YAML frontmatter");
  }
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) {
    throw new CliError("SKILL_BUNDLE_INVALID", "SKILL.md frontmatter is not closed");
  }
  const fields = new Map<string, string>();
  for (const line of normalized.slice(4, end).split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const rawValue = line.slice(separator + 1).trim();
    const value =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
        ? rawValue.slice(1, -1)
        : rawValue;
    fields.set(key, value);
  }

  const name = fields.get("name");
  const description = fields.get("description");
  const requiresCli = fields.get("requires-cli") ?? fields.get("requiresCli");
  if (!name || !description || !requiresCli) {
    throw new CliError(
      "SKILL_BUNDLE_INVALID",
      "SKILL.md frontmatter must declare name, description and requires-cli"
    );
  }
  return { name, description, requiresCli };
}

export async function listBundledSkills(): Promise<SkillListData> {
  const baseline = await readBaselineBundle();
  const verified = verifySkillsBundle(baseline.manifest, baseline.bundle);
  const skills: SkillListEntry[] = [];
  const names = new Set<string>();

  for (const file of verified.files) {
    if (!file.path.endsWith("/SKILL.md")) continue;
    const entry = verified.entries.get(file.path);
    if (!entry) continue;
    const frontmatter = parseSkillFrontmatter(entry.data.toString("utf8"));
    if (names.has(frontmatter.name)) {
      throw new CliError("SKILL_BUNDLE_INVALID", `duplicate skill name: ${frontmatter.name}`);
    }
    names.add(frontmatter.name);
    skills.push({
      name: frontmatter.name,
      description: frontmatter.description,
      requiresCli: frontmatter.requiresCli,
      revision: verified.manifest.revision,
    });
  }

  skills.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return {
    revision: verified.manifest.revision,
    minCliVersion: verified.manifest.minCliVersion,
    skills,
  };
}