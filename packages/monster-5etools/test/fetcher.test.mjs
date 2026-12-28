import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveDefaultCacheDir, resolveMonsterSource } from "../dist/index.js";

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

  it("uses safe per-user default cache directories across platforms, writes atomically without leftover .tmp files, and coalesces concurrent in-flight fetches", async () => {
    assert.equal(
      resolveDefaultCacheDir("win32", { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" }, "C:\\Users\\Alice"),
      join("C:\\Users\\Alice\\AppData\\Local", "ArcaneDesk", "5etools-cache"),
    );
    assert.equal(
      resolveDefaultCacheDir("darwin", {}, "/Users/alice"),
      join("/Users/alice", "Library", "Caches", "ArcaneDesk", "5etools-cache"),
    );
    assert.equal(
      resolveDefaultCacheDir("linux", { XDG_CACHE_HOME: "/home/alice/.cache" }, "/home/alice", 1000),
      join("/home/alice/.cache", "arcanedesk", "5etools-cache"),
    );
    assert.equal(
      resolveDefaultCacheDir("linux", {}, "/home/alice", 1000),
      join(tmpdir(), "arcanedesk-5etools-cache-1000"),
    );

    const cacheDir = makeTempCache();
    let indexHits = 0;
    let bookHits = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      await new Promise((r) => setTimeout(r, 15));
      if (String(url) === "https://coalesce.example/data/bestiary/index.json") {
        indexHits += 1;
        return new Response(JSON.stringify({ MM: "bestiary-mm.json" }), { status: 200 });
      }
      if (String(url) === "https://coalesce.example/data/bestiary/bestiary-mm.json") {
        bookHits += 1;
        return new Response(
          JSON.stringify({
            monster: [
              {
                name: "Goblin",
                source: "MM",
                size: ["S"],
                type: "humanoid",
                ac: [15],
                hp: { average: 7, formula: "2d6" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    try {
      const concurrentResults = await Promise.all(
        Array.from({ length: 5 }, () =>
          resolveMonsterSource(
            { name: "Goblin", source: "MM" },
            { baseUrls: ["https://coalesce.example"], cacheDir },
          ),
        ),
      );
      assert.equal(concurrentResults.length, 5);
      for (const res of concurrentResults) {
        assert.equal(res.enName, "Goblin");
      }
      assert.equal(indexHits, 1, "Concurrent index.json requests must coalesce into 1 fetch");
      assert.equal(bookHits, 1, "Concurrent bestiary-mm.json requests must coalesce into 1 fetch");

      const cachedFiles = readdirSync(cacheDir);
      assert.equal(cachedFiles.length, 2);
      assert.equal(
        cachedFiles.some((f) => f.endsWith(".tmp")),
        false,
        "Atomic cache writes must not leave .tmp files behind",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
