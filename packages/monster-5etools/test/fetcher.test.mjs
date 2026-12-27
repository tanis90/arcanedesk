import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveMonsterSource } from "../dist/index.js";

const tempDirs = [];

function makeTempCache() {
  const dir = mkdtempSync(join(tmpdir(), "monster-5etools-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const handler = routes[url];
    if (!handler) {
      return new Response("Not Found", { status: 404 });
    }
    if (typeof handler === "function") {
      return await handler(url);
    }
    return new Response(JSON.stringify(handler), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

describe("resolveMonsterSource", () => {
  it("hits the primary Chinese mirror and caches per book on disk", async () => {
    const cacheDir = makeTempCache();
    const { fetchImpl, calls } = createMockFetch({
      "https://cn.example/data/bestiary/index.json": { MM: "bestiary-mm.json" },
      "https://cn.example/data/bestiary/bestiary-mm.json": {
        monster: [
          {
            name: "噬脑怪",
            ENG_name: "Intellect Devourer",
            source: "MM",
            size: ["T"],
            type: "aberration",
            ac: [12],
            hp: { average: 21, formula: "6d4 + 6" },
            action: [
              {
                name: "利爪",
                entries: ["{@atk mw} 命中{@hit 4}，{@h}7（{@damage 2d4 + 2}）点挥砍伤害。"],
              },
            ],
          },
        ],
      },
    });

    const first = await resolveMonsterSource(
      { name: "噬脑怪" },
      { baseUrls: ["https://cn.example", "https://en.example"], cacheDir, fetchImpl },
    );

    assert.equal(first.origin, "https://cn.example");
    assert.equal(first.enName, "Intellect Devourer");
    assert.equal(first.zhName, "噬脑怪");
    assert.equal(first.source, "MM");
    assert.equal(first.fellBackToEnglish, false);
    assert.equal(calls.length, 2);

    // Second call should hit disk cache with zero additional network requests
    const second = await resolveMonsterSource(
      { id: "intellect-devourer:mm" },
      { baseUrls: ["https://cn.example", "https://en.example"], cacheDir, fetchImpl },
    );
    assert.equal(second.enName, "Intellect Devourer");
    assert.equal(calls.length, 2);
  });

  it("falls back to English mirror on 500 error while preserving zhName", async () => {
    const cacheDir = makeTempCache();
    const { fetchImpl } = createMockFetch({
      "https://cn.example/data/bestiary/index.json": () => new Response("Server Error", { status: 500 }),
      "https://en.example/data/bestiary/index.json": { MM: "bestiary-mm.json" },
      "https://en.example/data/bestiary/bestiary-mm.json": {
        monster: [
          {
            name: "Bugbear",
            source: "MM",
            size: ["M"],
            type: { type: "humanoid", tags: ["goblinoid"] },
            ac: [{ ac: 16, from: ["hide armor", "shield"] }],
            hp: { average: 27, formula: "5d8 + 5" },
          },
        ],
      },
    });

    const resolved = await resolveMonsterSource(
      { name: "熊地精" },
      { baseUrls: ["https://cn.example", "https://en.example"], cacheDir, fetchImpl },
    );

    assert.equal(resolved.origin, "https://en.example");
    assert.equal(resolved.enName, "Bugbear");
    assert.equal(resolved.zhName, "熊地精");
    assert.equal(resolved.fellBackToEnglish, true);
  });

  it("falls back to English mirror when Chinese mirror has corrupted mechanical tags", async () => {
    const cacheDir = makeTempCache();
    const { fetchImpl } = createMockFetch({
      "https://cn.example/data/bestiary/index.json": { MM: "bestiary-mm.json" },
      "https://cn.example/data/bestiary/bestiary-mm.json": {
        monster: [
          {
            name: "噬脑怪",
            ENG_name: "Intellect Devourer",
            source: "MM",
            ac: [12],
            hp: { average: 21 },
            action: [
              {
                name: "利爪",
                entries: ["{@atk broken_tag} {@hit NaN}"],
              },
            ],
          },
        ],
      },
      "https://en.example/data/bestiary/index.json": { MM: "bestiary-mm.json" },
      "https://en.example/data/bestiary/bestiary-mm.json": {
        monster: [
          {
            name: "Intellect Devourer",
            source: "MM",
            ac: [12],
            hp: { average: 21 },
            action: [
              {
                name: "Claws",
                entries: ["{@atk mw} {@hit 4} to hit, {@h}7 ({@damage 2d4 + 2}) slashing damage."],
              },
            ],
          },
        ],
      },
    });

    const resolved = await resolveMonsterSource(
      { name: "Intellect Devourer", source: "MM" },
      { baseUrls: ["https://cn.example", "https://en.example"], cacheDir, fetchImpl },
    );

    assert.equal(resolved.origin, "https://en.example");
    assert.equal(resolved.fellBackToEnglish, true);
    assert.equal(resolved.zhName, "噬脑怪");
  });

  it("resolves _copy inheritance and _mod operations recursively", async () => {
    const cacheDir = makeTempCache();
    const { fetchImpl } = createMockFetch({
      "https://en.example/data/bestiary/index.json": {
        MM: "bestiary-mm.json",
        LMoP: "bestiary-lmop.json",
      },
      "https://en.example/data/bestiary/bestiary-mm.json": {
        monster: [
          {
            name: "Bugbear",
            source: "MM",
            size: ["M"],
            type: "humanoid",
            ac: [16],
            hp: { average: 27, formula: "5d8 + 5" },
            str: 15,
            dex: 14,
            con: 13,
            int: 8,
            wis: 11,
            cha: 9,
            trait: [
              { name: "Brute", entries: ["A melee weapon deals one extra die of its damage."] },
              { name: "Heart of Hruggek", entries: ["Advantage on saves vs charmed."] },
            ],
            action: [
              {
                name: "Morningstar",
                entries: ["{@atk mw} {@hit 4} to hit, {@h}11 ({@damage 2d8 + 2}) piercing damage."],
              },
            ],
          },
        ],
      },
      "https://en.example/data/bestiary/bestiary-lmop.json": {
        monster: [
          {
            name: "Klarg",
            source: "LMoP",
            _copy: {
              name: "Bugbear",
              source: "MM",
              _mod: {
                hp: { mode: "scalarAddProp", prop: "average", scalar: 10 },
                trait: [
                  { mode: "removeArr", names: "Heart of Hruggek" },
                  {
                    mode: "appendArr",
                    items: { name: "Wolf Companion", entries: ["Klarg fights alongside Ripper."] },
                  },
                ],
                action: {
                  mode: "replaceArr",
                  replace: "Morningstar",
                  items: {
                    name: "Klarg's Morningstar",
                    entries: ["{@atk mw} {@hit 5} to hit, {@h}12 ({@damage 2d8 + 3}) piercing damage."],
                  },
                },
              },
            },
          },
        ],
      },
    });

    const resolved = await resolveMonsterSource(
      { name: "Klarg", source: "LMoP" },
      { baseUrls: ["https://en.example"], cacheDir, fetchImpl },
    );

    assert.equal(resolved.record.name, "Klarg");
    assert.equal(resolved.record.hp?.average, 37);
    assert.equal(resolved.record.str, 15);
    assert.equal(resolved.record._copy, undefined);
    assert.deepEqual(
      resolved.record.trait?.map((t) => t.name),
      ["Brute", "Wolf Companion"],
    );
    assert.equal(resolved.record.action?.[0]?.name, "Klarg's Morningstar");
  });
});
