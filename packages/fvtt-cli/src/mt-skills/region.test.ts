import { describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import {
  normalizeSkillsBaseUrl,
  resolveSkillsBaseUrl,
  resolveSkillsRegion,
  SKILLS_REGION_BASE_URLS,
} from "./region.js";

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return error.code;
    throw error;
  }
  throw new Error("expected the call to throw");
}

describe("resolveSkillsRegion", () => {
  it("defaults to cn", () => {
    expect(resolveSkillsRegion({})).toBe("cn");
    expect(resolveSkillsRegion({ ARCANE_REGION: "" })).toBe("cn");
  });

  it("accepts cn and intl", () => {
    expect(resolveSkillsRegion({ ARCANE_REGION: "cn" })).toBe("cn");
    expect(resolveSkillsRegion({ ARCANE_REGION: "intl" })).toBe("intl");
  });

  it("rejects unknown regions", () => {
    expect(errorCode(() => resolveSkillsRegion({ ARCANE_REGION: "us" }))).toBe("INPUT_INVALID");
  });
});

describe("resolveSkillsBaseUrl", () => {
  it("uses the region default without overrides", () => {
    expect(resolveSkillsBaseUrl({ env: {} })).toEqual({
      region: "cn",
      baseUrl: SKILLS_REGION_BASE_URLS.cn,
    });
    expect(resolveSkillsBaseUrl({ env: { ARCANE_REGION: "intl" } })).toEqual({
      region: "intl",
      baseUrl: SKILLS_REGION_BASE_URLS.intl,
    });
  });

  it("prefers --skills-base-url over the environment and region", () => {
    expect(
      resolveSkillsBaseUrl({
        flag: "https://example.test/skills/",
        env: { ARCANE_CLI_SKILLS_BASE_URL: "https://env.test/skills", ARCANE_REGION: "intl" },
      })
    ).toEqual({ region: "intl", baseUrl: "https://example.test/skills" });
  });

  it("uses the environment override when no flag is given", () => {
    expect(
      resolveSkillsBaseUrl({
        env: { ARCANE_CLI_SKILLS_BASE_URL: "http://127.0.0.1:8080/root/" },
      })
    ).toEqual({ region: "cn", baseUrl: "http://127.0.0.1:8080/root" });
  });

  it("allows HTTP only on exact loopback hosts", () => {
    expect(normalizeSkillsBaseUrl("http://127.0.0.1:9000/x")).toBe("http://127.0.0.1:9000/x");
    expect(normalizeSkillsBaseUrl("http://localhost:9000/x")).toBe("http://localhost:9000/x");
    expect(errorCode(() => normalizeSkillsBaseUrl("http://example.com/x"))).toBe("INPUT_INVALID");
    expect(errorCode(() => normalizeSkillsBaseUrl("http://127.0.0.1.example.com/x"))).toBe(
      "INPUT_INVALID"
    );
    expect(errorCode(() => normalizeSkillsBaseUrl("ftp://127.0.0.1/x"))).toBe("INPUT_INVALID");
  });
});