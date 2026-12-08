import { describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import { canonicalJson, sha256Hex } from "../output.js";
import { urlDigest } from "../page-profile.js";
import { parsePackLimit } from "./packs.js";
import {
  normalizePlanHash,
  planSha256,
  planSummary,
  projectPackEntry,
  projectPackList,
  projectPackPage,
  projectRulesets,
} from "./project.js";

describe("planSha256", () => {
  it("hashes canonical JSON and tolerates object key order", () => {
    const left = { kind: "module", totals: { entries: 3, packs: 1 } };
    const right = { totals: { packs: 1, entries: 3 }, kind: "module" };
    const expected = `sha256:${sha256Hex(canonicalJson(left))}`;
    expect(planSha256(left)).toBe(expected);
    expect(planSha256(right)).toBe(expected);
  });
});

describe("normalizePlanHash", () => {
  it("accepts digests with or without the sha256 prefix", () => {
    const hex = "a".repeat(64);
    expect(normalizePlanHash(hex)).toBe(`sha256:${hex}`);
    expect(normalizePlanHash(`sha256:${hex}`)).toBe(`sha256:${hex}`);
    expect(normalizePlanHash(hex.toUpperCase())).toBe(`sha256:${hex}`);
  });

  it("rejects malformed digests", () => {
    for (const value of ["", "abc", "g".repeat(64), undefined]) {
      expect(() => normalizePlanHash(value)).toThrowError(CliError);
    }
  });
});

describe("planSummary", () => {
  it("keeps kind and totals counts including entries", () => {
    const summary = planSummary({
      kind: "module",
      totals: { packs: 1, entries: 2000, assetBytes: 0 },
    });
    expect(summary.kind).toBe("module");
    expect(summary.entryCount).toBe(2000);
    expect(summary.packs).toBe(1);
    expect(summary.totals).toEqual({ packs: 1, entries: 2000, assetBytes: 0 });
  });
});

describe("pack projections", () => {
  it("drops img and keeps level", () => {
    expect(
      projectPackEntry({ id: "a", name: "Alpha", type: "Item", img: "https://x/y.png", level: 3 })
    ).toEqual({ id: "a", name: "Alpha", type: "Item", level: 3 });
    expect(projectPackEntry({ id: "b", name: "Beta", type: "Actor" })).toEqual({
      id: "b",
      name: "Beta",
      type: "Actor",
    });
  });

  it("projects a pack page without img URLs", () => {
    const page = projectPackPage({
      pack: {
        packId: "p",
        name: "Pack",
        label: "Pack",
        type: "Item",
        version: "1.0.0",
        entryCount: 2,
        importedAt: "x",
      },
      revision: "rev-1",
      entries: [
        { id: "1", name: "One", type: "Item", img: "https://x/1.png", level: 1 },
        { id: "2", name: "Two", type: "Item", img: null },
      ],
      total: 2,
      nextCursor: null,
      query: null,
      limit: 50,
    });
    expect(page.entries).toEqual([
      { id: "1", name: "One", type: "Item", level: 1 },
      { id: "2", name: "Two", type: "Item" },
    ]);
    expect(JSON.stringify(page)).not.toContain("img");
  });

  it("projects library modules and packs", () => {
    const list = projectPackList({
      revision: "rev-1",
      modules: [
        {
          moduleId: "m",
          title: "Module",
          packs: [
            {
              packId: "p",
              moduleId: "m",
              name: "Pack",
              label: "Pack",
              type: "Item",
              version: "1.0.0",
              entryCount: 2,
              importedAt: "x",
            },
          ],
        },
      ],
      packCount: 1,
      total: 1,
      limit: 50,
      nextCursor: null,
    });
    expect(list.modules).toEqual([
      {
        moduleId: "m",
        title: "Module",
        packs: [
          { packId: "p", name: "Pack", label: "Pack", type: "Item", version: "1.0.0", moduleId: "m", entryCount: 2 },
        ],
      },
    ]);
  });
});

describe("ruleset projection", () => {
  it("normalizes object and string entries", () => {
    expect(
      projectRulesets({
        rulesets: [
          { id: "2014", label: "D&D 2014", system: "dnd5e" },
          "coc7",
          { id: "2024", label: "D&D 2024", system: "dnd5e", supportLevel: "full" },
        ],
      })
    ).toEqual([
      { id: "2014", label: "D&D 2014", system: "dnd5e" },
      { id: "coc7", label: "coc7", system: null },
      { id: "2024", label: "D&D 2024", system: "dnd5e", supportLevel: "full" },
    ]);
  });
});

describe("limit clamping", () => {
  it("accepts 1..50 and rejects 0 or 51", () => {
    expect(parsePackLimit(undefined)).toBeUndefined();
    expect(parsePackLimit("50")).toBe(50);
    expect(() => parsePackLimit("51")).toThrowError(CliError);
    expect(() => parsePackLimit("0")).toThrowError(CliError);
  });
});

describe("urlDigest", () => {
  it("ignores lobby query parameters and keeps the play campaign", () => {
    expect(urlDigest("https://a.example/user-files/compat/lobby.html?x=1")).toBe(
      urlDigest("https://a.example/user-files/compat/lobby.html")
    );
    expect(urlDigest("https://a.example/user-files/compat/play.html?campaign=c1")).not.toBe(
      urlDigest("https://a.example/user-files/compat/play.html?campaign=c2")
    );
  });
});