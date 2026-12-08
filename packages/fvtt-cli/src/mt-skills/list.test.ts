import { describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import { parseSkillFrontmatter } from "./list.js";

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return error.code;
    throw error;
  }
  throw new Error("expected the call to throw");
}

describe("parseSkillFrontmatter", () => {
  it("reads name, description and requires-cli", () => {
    const text = [
      "---",
      "name: arcane-cli-shared",
      'description: "共用规则：连接、输出与安全"',
      'requires-cli: ">=0.1.0"',
      "---",
      "",
      "# body",
    ].join("\n");
    expect(parseSkillFrontmatter(text)).toEqual({
      name: "arcane-cli-shared",
      description: "共用规则：连接、输出与安全",
      requiresCli: ">=0.1.0",
    });
  });

  it("accepts CRLF and an unquoted version", () => {
    const text = "---\r\nname: x\r\ndescription: y\r\nrequires-cli: >=0.1.0\r\n---\r\n";
    expect(parseSkillFrontmatter(text)).toEqual({
      name: "x",
      description: "y",
      requiresCli: ">=0.1.0",
    });
  });

  it("rejects missing frontmatter fields", () => {
    expect(errorCode(() => parseSkillFrontmatter("---\nname: x\n---\n"))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
    expect(errorCode(() => parseSkillFrontmatter("# no frontmatter"))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
    expect(errorCode(() => parseSkillFrontmatter("---\nname: x\n"))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
  });
});