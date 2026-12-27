import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { searchMonsters } from "../dist/index.js";

describe("searchMonsters", () => {
  it("finds monsters by exact Chinese query (噬脑怪, 熊地精)", () => {
    const dev = searchMonsters({ query: "噬脑怪" });
    assert.ok(dev.total >= 1);
    assert.equal(dev.results[0]?.en, "Intellect Devourer");
    assert.equal(dev.results[0]?.zh, "噬脑怪");
    assert.equal(dev.results[0]?.source, "MM");

    const bug = searchMonsters({ query: "熊地精" });
    assert.ok(bug.total >= 1);
    assert.equal(bug.results[0]?.en, "Bugbear");
    assert.equal(bug.results[0]?.zh, "熊地精");
    assert.equal(bug.results[0]?.source, "MM");
  });

  it("finds monsters by exact English query (Intellect Devourer, Bugbear)", () => {
    const dev = searchMonsters({ query: "Intellect Devourer" });
    assert.ok(dev.total >= 1);
    assert.equal(dev.results[0]?.en, "Intellect Devourer");
    assert.equal(dev.results[0]?.source, "MM");

    const bug = searchMonsters({ query: "bugbear" });
    assert.ok(bug.total >= 1);
    assert.equal(bug.results[0]?.en, "Bugbear");
    assert.equal(bug.results[0]?.source, "MM");
  });

  it("supports partial fuzzy/substring and alias queries", () => {
    const partial = searchMonsters({ query: "devour" });
    assert.ok(partial.results.some((h) => h.en === "Intellect Devourer"));

    const alias = searchMonsters({ query: "illithid" });
    assert.ok(alias.results.some((h) => h.en === "Mind Flayer"));
  });

  it("filters by source and respects limit bounds", () => {
    const xmmOnly = searchMonsters({ query: "Intellect Devourer", source: "XMM" });
    assert.ok(xmmOnly.results.length >= 1);
    assert.ok(xmmOnly.results.every((h) => h.source === "XMM"));

    const limited = searchMonsters({ query: "dragon", limit: 3 });
    assert.equal(limited.results.length, 3);
    assert.ok(limited.total > 3);

    const clampedMax = searchMonsters({ query: "a", limit: 99 });
    assert.equal(clampedMax.results.length, 30);
  });

  it("returns empty results for blank query", () => {
    const empty = searchMonsters({ query: "   " });
    assert.equal(empty.total, 0);
    assert.deepEqual(empty.results, []);
  });
});
