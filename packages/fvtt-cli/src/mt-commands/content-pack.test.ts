import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPackBuildFoundryHandler,
  createPackBuildMtHandler,
  deterministicFoundryId,
  parseContent5eFetchInput,
  parseDslCompileInput,
  parsePackBuildInput,
  registerContentPackCommands,
  registerPackBuildCommand,
  type ContentPackDeps,
} from "./content-pack.js";
import { classifyUrl } from "../page-profile.js";
import type { PageTarget } from "../page-target.js";
import { createFakePage } from "../testing/fake-page.js";
import { fakePlayPage } from "../testing/fixtures/fake-play-page.js";
import { runCli, withFakeCdp } from "../testing/run-cli.js";

function toPageTarget(target: {
  id: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
}): PageTarget {
  return {
    id: target.id,
    type: "page",
    title: target.title,
    url: target.url,
    webSocketDebuggerUrl: target.webSocketDebuggerUrl,
    classified: classifyUrl(target.url),
  };
}

function makeCommand(
  name: string,
  opts: Record<string, unknown>,
  globals: Record<string, unknown> = {}
): Command {
  const command = new Command(name);
  vi.spyOn(command, "opts").mockReturnValue(opts as any);
  vi.spyOn(command, "optsWithGlobals").mockReturnValue({ ...globals, ...opts } as any);
  return command;
}

function captureStdout(): {
  lines: string[];
  lastJson: () => Record<string, any>;
  restore: () => void;
} {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as any);
  return {
    lines,
    lastJson: () => JSON.parse(lines.join("")),
    restore: () => spy.mockRestore(),
  };
}

function installFakeItemEnvironment(globals: Record<string, any>): {
  worldItems: Array<Record<string, any>>;
  createdFolders: Array<Record<string, any>>;
  embeddedCreateCalls: Array<{ type: string; options: Record<string, any> | undefined }>;
} {
  const worldItems: Array<Record<string, any>> = [];
  const createdFolders: Array<Record<string, any>> = [];
  const embeddedCreateCalls: Array<{ type: string; options: Record<string, any> | undefined }> = [];
  const foldersList: Array<Record<string, any>> = [];

  globals.game.folders = foldersList;
  globals.game.items = worldItems;

  globals.Folder = {
    create: async (data: Record<string, any>) => {
      const folder = { id: `folder-${createdFolders.length + 1}`, ...data };
      createdFolders.push(folder);
      foldersList.push(folder);
      return folder;
    },
  };

  globals.Item = {
    create: async (itemData: Record<string, any>, opts?: Record<string, any>) => {
      const id =
        opts?.keepId === true &&
        typeof itemData._id === "string" &&
        /^[A-Za-z0-9]{16}$/.test(itemData._id)
          ? itemData._id
          : `item-${worldItems.length + 1}`;
      const keepEmbedded = opts?.keepId === true || opts?.keepEmbeddedIds === true;
      const doc: Record<string, any> = {
        id,
        _id: id,
        uuid: `Item.${id}`,
        name: itemData.name,
        type: itemData.type,
        folder: itemData.folder ?? null,
        img: itemData.img ?? null,
        system: structuredClone(itemData.system ?? {}),
        effects: structuredClone(itemData.effects ?? []).map((e: any, idx: number) => ({
          ...e,
          _id: keepEmbedded ? e._id : `randCreateFx000${idx}`,
        })),
        flags: structuredClone(itemData.flags ?? {}),
        update: async (patch: Record<string, any>) => {
          if (patch.name !== undefined) doc.name = patch.name;
          if (patch.system !== undefined) doc.system = patch.system;
          if (patch.flags !== undefined) doc.flags = patch.flags;
          return doc;
        },
        deleteEmbeddedDocuments: async (_type: string, ids: string[]) => {
          doc.effects = doc.effects.filter(
            (e: any) => !ids.includes(e._id) && !ids.includes(e.id)
          );
        },
        createEmbeddedDocuments: async (
          type: string,
          docs: Array<Record<string, any>>,
          options?: Record<string, any>
        ) => {
          embeddedCreateCalls.push({ type, options });
          const inserted = structuredClone(docs).map((e: any, idx: number) => ({
            ...e,
            _id: options?.keepId === true ? e._id : `randUpdateFx000${idx}`,
          }));
          doc.effects.push(...inserted);
          return inserted;
        },
      };
      worldItems.push(doc);
      return doc;
    },
  };

  return { worldItems, createdFolders, embeddedCreateCalls };
}

function createMockDeps(): ContentPackDeps & { zipCalls: Array<Record<string, any>> } {
  const zipCalls: Array<Record<string, any>> = [];
  return {
    zipCalls,
    search5eContent: async params => ({
      total: 1,
      results: [{ identifier: "fighter", name: "战士", enName: "Fighter", ruleset: params.ruleset ?? "2024" }],
    }),
    fetch5eSpell: async ({ name }) => ({
      identifier: "shield",
      enName: "Shield",
      zhName: "护盾术",
      source: "XPHB",
      ruleset: "2024",
      spellClasses: ["sorcerer", "wizard"],
      rawSpell: {
        name,
        ENG_name: "Shield",
        level: 1,
        school: "A",
        time: [{ number: 1, unit: "reaction" }],
        range: { type: "point", distance: { type: "self" } },
        duration: [{ type: "timed", duration: { type: "round", amount: 1 } }],
        components: { v: true, s: true },
        entries: ["+5 bonus to AC until the start of your next turn."],
      },
      description: "<p>+5 bonus to AC until the start of your next turn.</p>",
    }),
    fetch5eClassBundle: async ({ className }) => ({
      classIdentifier: "fighter",
      name: className,
      enName: "Fighter",
      ruleset: "2024",
      rawClass: {
        hd: { number: 1, faces: 10 },
        proficiency: ["str", "con"],
      },
      features: [
        {
          identifier: "second-wind",
          name: "回气",
          enName: "Second Wind",
          level: 1,
          isSubclass: false,
          consumes: { max: "2", recovery: "sr" },
          plainText: "恢复生命值。".repeat(150),
          description: "<p>恢复 1d10 + 战士等级生命值。</p>",
        },
        {
          identifier: "indomitable",
          name: "不屈",
          enName: "Indomitable",
          level: 9,
          isSubclass: false,
          plainText: "Reroll a failed saving throw.",
        },
      ],
    }),
    fetch5eRule: async params => ({
      query: params.query ?? params.name,
      ruleset: params.ruleset ?? "2024",
      total: 1,
      entries: [
        {
          identifier: "exhaustion",
          category: "condition",
          name: "力竭",
          enName: "Exhaustion",
          source: params.source ?? "XPHB",
          ruleset: "2024",
          plainText: "D20 检定 -2×等级，速度 -5 尺×等级。",
        },
      ],
    }),
    fetch5eFeat: async params => ({
      query: params.query ?? params.name,
      ruleset: params.ruleset ?? "both",
      total: 2,
      entries: [
        { identifier: "alert", name: "警觉", enName: "Alert", source: "PHB", ruleset: "2014" },
        { identifier: "alert", name: "警觉", enName: "Alert", source: "XPHB", ruleset: "2024" },
      ],
    }),
    compile5eSpellToItem: (spell, { moduleId, spellClasses }) => ({
      _id: deterministicFoundryId(`${moduleId}:spell:${spell.identifier}`),
      name: spell.name,
      type: "spell",
      img: "icons/magic/defensive/shield-barrier-blue.webp",
      system: {
        identifier: spell.identifier,
        description: { value: spell.description },
        source: { book: spell.source, rules: "2024" },
      },
      flags: { arcanedesk: { spellClasses: spellClasses ?? spell.spellClasses } },
    }),
    compile5eClassBundleToPackDocs: (bundle, { moduleId, featureOverrides }) => {
      const swId = deterministicFoundryId(`${moduleId}:feat:second-wind`);
      const defaultFeat = {
        _id: swId,
        name: "回气",
        type: "feat",
        img: "icons/magic/life/heart-cross-strong-green.webp",
        system: {
          identifier: "second-wind",
          description: { value: "<p>恢复 1d10 + 战士等级生命值。</p>" },
          source: { book: "XPHB", rules: "2024" },
        },
      };
      return {
        classes: [
          {
            _id: deterministicFoundryId(`${moduleId}:class:${bundle.identifier}`),
            name: "战士",
            type: "class",
            system: { identifier: "fighter" },
          },
        ],
        features: [featureOverrides?.["second-wind"] ?? defaultFeat],
        spells: [],
      };
    },
    compileAutomationDsl: async ({ dslSource, contentItem }) => {
      if (dslSource.includes("BAD_DSL")) {
        return {
          ok: false,
          stage: "schema",
          diagnostics: [
            {
              code: "UNKNOWN_FIELD",
              message: "Unknown field in DSL",
              didYouMean: "activities",
              allowedValues: ["activities", "effects"],
              fixHint: "Use 'activities' instead.",
            },
          ],
        };
      }
      return {
        ok: true,
        summary: `${contentItem.identifier}: compiled`,
        item: {
          ...contentItem,
          system: {
            ...contentItem.system,
            activities: {
              actAuto000000001: {
                _id: "actAuto000000001",
                name: "Auto Activity",
                type: "heal",
                effects: [{ _id: "effAutoEffect001" }],
              },
            },
          },
          effects: [{ _id: "effAutoEffect001", name: "Auto Effect" }],
        },
        compilation: {},
      };
    },
    listDslPrimitivesReference: () => ({
      version: "1.0",
      primitives: ["attack", "save", "heal", "utility"],
    }),
    buildFoundryModuleZip: async options => {
      zipCalls.push(options);
      const bytes = Buffer.from(JSON.stringify({ moduleId: options.moduleId }));
      await writeFile(options.outputZipPath, bytes);
      return { zipPath: options.outputZipPath, byteLength: bytes.byteLength };
    },
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("content-5e-fetch", () => {
  it("supports search, spell, and class blueprints offline with 600-char plainText truncation", async () => {
    const deps = createMockDeps();
    const out = captureStdout();
    const program = new Command();
    registerContentPackCommands(program, deps);

    await program.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--action",
      "search",
      "--kind",
      "class",
      "--query",
      "战士",
      "--ruleset",
      "2024",
    ]);
    expect(out.lastJson().ok).toBe(true);
    expect(out.lastJson().data.total).toBe(1);

    out.lines.length = 0;
    await program.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--action",
      "spell",
      "--name",
      "护盾术",
    ]);
    expect(out.lastJson().data).toMatchObject({
      identifier: "shield",
      level: 1,
      spellClasses: ["sorcerer", "wizard"],
    });

    out.lines.length = 0;
    await program.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--action",
      "class",
      "--class-name",
      "Fighter",
      "--max-level",
      "5",
    ]);
    const classResp = out.lastJson();
    expect(classResp.ok).toBe(true);
    expect(classResp.data.identifier).toBe("fighter");
    expect(classResp.data.features).toHaveLength(1);
    expect(classResp.data.features[0].plainText.length).toBeLessThanOrEqual(600);
    expect(classResp.data.features[0].plainText.endsWith("…")).toBe(true);

    out.lines.length = 0;
    await program.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--action",
      "rule",
      "--name",
      "力竭",
      "--ruleset",
      "2024",
    ]);
    const ruleResp = out.lastJson();
    expect(ruleResp.ok).toBe(true);
    expect(ruleResp.meta).toMatchObject({ mode: "rule", offline: true });
    expect(ruleResp.data.entries[0]).toMatchObject({ identifier: "exhaustion", ruleset: "2024" });

    out.lines.length = 0;
    await program.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--action",
      "feat",
      "--query",
      "警觉",
      "--ruleset",
      "both",
    ]);
    const featResp = out.lastJson();
    expect(featResp.ok).toBe(true);
    expect(featResp.meta).toMatchObject({ mode: "feat", offline: true });
    expect(featResp.data.total).toBe(2);
  });

  it("searches offline bilingual monster index via --action search --kind monster", async () => {
    const out = captureStdout();
    const program = new Command();
    registerContentPackCommands(program);

    await program.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--action",
      "search",
      "--kind",
      "monster",
      "--query",
      "噬脑怪",
    ]);
    const zhResp = out.lastJson();
    expect(zhResp.ok).toBe(true);
    expect(zhResp.meta).toMatchObject({
      action: "content-5e-fetch",
      mode: "search",
      offline: true,
    });
    expect(zhResp.data.total).toBeGreaterThan(0);
    expect(
      zhResp.data.results.some((hit: any) => hit.en === "Intellect Devourer")
    ).toBe(true);

    out.lines.length = 0;
    await program.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--action",
      "search",
      "--kind",
      "monster",
      "--query",
      "Goblin",
      "--source",
      "MM",
      "--limit",
      "3",
    ]);
    const enResp = out.lastJson();
    expect(enResp.ok).toBe(true);
    expect(enResp.data.results.length).toBeLessThanOrEqual(3);
    expect(enResp.data.results.length).toBeGreaterThan(0);
    expect(enResp.data.results.every((hit: any) => hit.source === "MM")).toBe(true);
  });

  it("supports --json-file, --out, and injectable deps.searchMonsters for --kind monster", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "arcanedesk-monster-search-"));
    tempDirs.push(tmp);
    const payloadFile = path.join(tmp, "query.json");
    const outFile = path.join(tmp, "results.json");
    await writeFile(
      payloadFile,
      JSON.stringify({
        action: "search",
        kind: "monster",
        query: "Mind Flayer",
        source: "MM",
        limit: 2,
      }),
      "utf8"
    );

    const out = captureStdout();
    const program = new Command();
    registerContentPackCommands(program);

    await program.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--json-file",
      payloadFile,
      "--out",
      outFile,
    ]);
    const resp = out.lastJson();
    expect(resp.ok).toBe(true);
    expect(resp.data.results.some((hit: any) => hit.en === "Mind Flayer")).toBe(true);
    expect(resp.data.artifact).toBeDefined();

    const written = JSON.parse(await readFile(outFile, "utf8"));
    expect(written.query).toBe("Mind Flayer");
    expect(written.results.length).toBeLessThanOrEqual(2);

    // Injectable deps.searchMonsters override
    const spySearchMonsters = vi.fn(async input => ({
      query: input.query,
      total: 1,
      results: [{ id: "custom-monster_mm", en: "Custom Monster", source: input.source ?? "MM" }],
    }));
    const injectedProgram = new Command();
    registerContentPackCommands(injectedProgram, { searchMonsters: spySearchMonsters });
    out.lines.length = 0;
    await injectedProgram.parseAsync([
      "node",
      "cli",
      "content-5e-fetch",
      "--action",
      "search",
      "--kind",
      "monster",
      "--query",
      "噬脑怪",
      "--source",
      "MM",
      "--limit",
      "5",
    ]);
    expect(spySearchMonsters).toHaveBeenCalledWith({
      query: "噬脑怪",
      source: "MM",
      limit: 5,
    });
    expect(out.lastJson().data.results[0].id).toBe("custom-monster_mm");
  });

  it("rejects invalid action or missing monster query with INPUT_INVALID", async () => {
    await expect(parseContent5eFetchInput({ action: "bogus" })).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
    await expect(
      parseContent5eFetchInput({ action: "search", kind: "monster" })
    ).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
    await expect(
      parseContent5eFetchInput({ action: "search", kind: "monster", query: "   " })
    ).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
    await expect(
      parseContent5eFetchInput({ action: "rule", name: "   " })
    ).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
    await expect(
      parseContent5eFetchInput({ action: "feat", name: "警觉", ruleset: "3.5e" })
    ).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
  });

  it("executes bundled dist/cli.js offline for --kind monster and rejects removed monster-search", async () => {
    const unified = await runCli(
      ["content-5e-fetch", "--action", "search", "--kind", "monster", "--query", "噬脑怪"],
      { port: 9 }
    );
    expect(unified.code, unified.stdout + unified.stderr).toBe(0);
    expect(unified.json.ok).toBe(true);
    expect(unified.json.data.results.some((hit: any) => hit.en === "Intellect Devourer")).toBe(true);

    const removed = await runCli(["monster-search", "--query", "噬脑怪"], { port: 9 });
    expect(removed.code).toBe(2);
    expect(removed.stderr).toContain("unknown command 'monster-search'");
  });
});

describe("dsl-compile", () => {
  it("batch-compiles passing and failing DSL items and returns 1-turn self-correction diagnostics", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "arcanedesk-dsl-compile-"));
    tempDirs.push(tmp);
    const payloadFile = path.join(tmp, "batch.json");
    await writeFile(
      payloadFile,
      JSON.stringify({
        items: [
          { identifier: "second-wind", kind: "feat", dslSource: "activities: []" },
          { identifier: "bad-spell", kind: "spell", dslSource: "BAD_DSL" },
        ],
        includeReference: true,
      }),
      "utf8"
    );

    const deps = createMockDeps();
    const out = captureStdout();
    const program = new Command();
    registerContentPackCommands(program, deps);

    await program.parseAsync(["node", "cli", "dsl-compile", "--json-file", payloadFile]);
    const resp = out.lastJson();
    expect(resp.ok).toBe(true);
    expect(resp.data.ok).toBe(false);
    expect(resp.data.passedCount).toBe(1);
    expect(resp.data.failedCount).toBe(1);
    expect(resp.data.results[0]).toMatchObject({
      ok: true,
      identifier: "second-wind",
      activityNames: ["Auto Activity"],
      effectNames: ["Auto Effect"],
    });
    expect(resp.data.results[1].diagnostics[0]).toMatchObject({
      code: "UNKNOWN_FIELD",
      didYouMean: "activities",
      fixHint: "Use 'activities' instead.",
    });
    expect(resp.data.reference.primitives).toContain("heal");
  });

  it("rejects missing or empty items with INPUT_INVALID", async () => {
    await expect(parseDslCompileInput({})).rejects.toMatchObject({ code: "INPUT_INVALID" });
    await expect(parseDslCompileInput({ json: JSON.stringify({ items: [] }) })).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
  });

  it("accepts batches larger than 30 items without arbitrary upper count limit", async () => {
    const largeBatch = Array.from({ length: 45 }, (_, idx) => ({
      identifier: `feat-${idx + 1}`,
      kind: "feat" as const,
      dslSource: "activities: []",
    }));
    const parsed = await parseDslCompileInput({
      json: JSON.stringify({ items: largeBatch }),
    });
    expect(parsed.items).toHaveLength(45);

    const deps = createMockDeps();
    const out = captureStdout();
    const program = new Command();
    registerContentPackCommands(program, deps);

    await program.parseAsync([
      "node",
      "cli",
      "dsl-compile",
      "--json",
      JSON.stringify({ items: largeBatch }),
    ]);
    const resp = out.lastJson();
    expect(resp.ok).toBe(true);
    expect(resp.data.ok).toBe(true);
    expect(resp.data.passedCount).toBe(45);
    expect(resp.data.failedCount).toBe(0);
    expect(resp.data.results).toHaveLength(45);
  });
});

describe("pack-build (module_zip and world_items)", () => {
  it("builds a module_zip offline without CDP and rejects path traversal or failed DSL before writing ZIP", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "arcanedesk-pack-zip-"));
    tempDirs.push(tmp);

    const deps = createMockDeps();
    const program = new Command();
    registerPackBuildCommand(program, async (_cmd, fn) => fn(), {}, {}, deps);

    // 1) Reject '..' traversal
    const badFile = path.join(tmp, "traverse.json");
    await writeFile(
      badFile,
      JSON.stringify({
        moduleId: "arcane-fighter-2024",
        title: "战士合集",
        outDir: tmp,
        outputFileName: "../escape.zip",
        classes: [{ className: "Fighter" }],
      }),
      "utf8"
    );
    await expect(
      program.parseAsync(["node", "cli", "pack-build", "--json-file", badFile])
    ).rejects.toMatchObject({ code: "FILE_OUTSIDE_FENCE" });
    expect(deps.zipCalls).toHaveLength(0);

    // 2) Reject failed DSL override with DSL_COMPILATION_FAILED
    const failDslFile = path.join(tmp, "fail-dsl.json");
    await writeFile(
      failDslFile,
      JSON.stringify({
        moduleId: "arcane-fighter-2024",
        title: "战士合集",
        outDir: tmp,
        classes: [{ className: "Fighter" }],
        dslOverrides: [{ identifier: "second-wind", dslSource: "BAD_DSL" }],
      }),
      "utf8"
    );
    await expect(
      program.parseAsync(["node", "cli", "pack-build", "--json-file", failDslFile])
    ).rejects.toMatchObject({ code: "DSL_COMPILATION_FAILED" });
    expect(deps.zipCalls).toHaveLength(0);

    // 3) Happy path module_zip
    const okFile = path.join(tmp, "ok.json");
    await writeFile(
      okFile,
      JSON.stringify({
        moduleId: "arcane-fighter-2024",
        title: "战士1-20级自动化合集",
        outDir: tmp,
        classes: [{ className: "Fighter" }],
        spells: [{ name: "Shield" }],
        dslOverrides: [
          { identifier: "second-wind", dslSource: "activities: []" },
          { identifier: "shield", dslSource: "effects: []" },
        ],
      }),
      "utf8"
    );

    const out = captureStdout();
    await program.parseAsync(["node", "cli", "pack-build", "--json-file", okFile]);
    const resp = out.lastJson();
    expect(resp.ok).toBe(true);
    expect(resp.data).toMatchObject({
      status: "completed",
      targetMode: "module_zip",
      moduleId: "arcane-fighter-2024",
      sourcePath: "arcane-fighter-2024.zip",
      packCounts: { classes: 1, features: 1, spells: 1 },
      packIdsForCampaign: [
        "user-arcane-fighter-2024.classes",
        "user-arcane-fighter-2024.features",
        "user-arcane-fighter-2024.spells",
      ],
      dslCompiledIdentifiers: ["second-wind", "shield"],
    });
    const writtenZip = await readFile(path.join(tmp, "arcane-fighter-2024.zip"), "utf8");
    expect(JSON.parse(writtenZip).moduleId).toBe("arcane-fighter-2024");
  });

  it("enforces --yes, --no-gm, and play-page guards on world_items mode", async () => {
    const deps = createMockDeps();
    const foundryHandler = createPackBuildFoundryHandler(deps);
    const mtHandler = createPackBuildMtHandler(deps);
    const dummyTarget = toPageTarget({
      id: "t1",
      title: "Foundry",
      url: "http://127.0.0.1:30000/game",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t1",
    });

    const payloadJson = JSON.stringify({
      targetMode: "world_items",
      dslOverrides: [{ identifier: "star-cut", kind: "feat", name: "星界斩", dslSource: "ok: 1" }],
    });

    // Missing --yes
    await expect(
      foundryHandler(makeCommand("pack-build", { json: payloadJson }), {
        target: dummyTarget,
        endpoint: { host: "127.0.0.1", port: 9222 },
      })
    ).rejects.toMatchObject({ code: "INPUT_INVALID" });

    // --no-gm
    await expect(
      mtHandler(makeCommand("pack-build", { json: payloadJson, yes: true, gm: false }), {
        profileFlag: "mtcompat",
        target: dummyTarget,
        page: "play",
      })
    ).rejects.toMatchObject({ code: "INPUT_INVALID" });

    // Lobby page rejected with PAGE_UNEXPECTED
    await expect(
      mtHandler(makeCommand("pack-build", { json: payloadJson, yes: true }), {
        profileFlag: "mtcompat",
        target: dummyTarget,
        page: "lobby",
      })
    ).rejects.toMatchObject({ code: "PAGE_UNEXPECTED" });
  });

  it("creates and updates live world Items on both standard Foundry (/game) and mtcompat (play.html)", async () => {
    const deps = createMockDeps();
    const foundryHandler = createPackBuildFoundryHandler(deps);
    const mtHandler = createPackBuildMtHandler(deps);
    const payloadJson = JSON.stringify({
      targetMode: "world_items",
      targetFolder: "自动化物品",
      spells: [{ name: "护盾术" }],
      dslOverrides: [{ identifier: "shield", dslSource: "effects: []" }],
    });

    // 1) Standard Foundry (/game) create + update
    const gameUrl = "http://127.0.0.1:30000/game";
    const fvttPage = createFakePage({
      kind: "other",
      url: gameUrl,
      globals: { game: { ready: true, user: { isGM: true } } },
    });
    const fvttEnv = installFakeItemEnvironment(fvttPage.globals);

    await withFakeCdp([], async server => {
      const out = captureStdout();
      const target = toPageTarget(
        server.addTarget({ id: "fvtt-game", url: gameUrl, title: "Foundry VTT", page: fvttPage })
      );
      await foundryHandler(makeCommand("pack-build", { json: payloadJson, yes: true }), {
        target,
        endpoint: { host: "127.0.0.1", port: server.port },
      });
      const createdResp = out.lastJson();
      expect(createdResp.ok).toBe(true);
      expect(createdResp.data).toMatchObject({
        status: "completed",
        profile: "foundry",
        targetMode: "world_items",
        createdCount: 1,
        updatedCount: 0,
      });
      expect(createdResp.data.itemUuids).toHaveLength(1);
      expect(fvttEnv.createdFolders[0]?.name).toBe("自动化物品");

      // Second call updates existing item by identifier instead of duplicating
      out.lines.length = 0;
      await foundryHandler(makeCommand("pack-build", { json: payloadJson, yes: true }), {
        target,
        endpoint: { host: "127.0.0.1", port: server.port },
      });
      const updatedResp = out.lastJson();
      expect(updatedResp.data.createdCount).toBe(0);
      expect(updatedResp.data.updatedCount).toBe(1);
      expect(fvttEnv.worldItems).toHaveLength(1);
      expect(fvttEnv.embeddedCreateCalls).toEqual([
        { type: "ActiveEffect", options: { keepId: true } },
      ]);
      expect(fvttEnv.worldItems[0]!.effects[0]._id).toBe("effAutoEffect001");
      expect(
        fvttEnv.worldItems[0]!.system.activities.actAuto000000001.effects[0]._id
      ).toBe(fvttEnv.worldItems[0]!.effects[0]._id);
    });

    // 2) mtcompat (play.html) via pageEval
    const playUrl = "https://arcanemap.com/user-files/compat/play.html";
    const mtPage = fakePlayPage({ url: playUrl });
    const mtEnv = installFakeItemEnvironment(mtPage.globals);

    await withFakeCdp([], async server => {
      const out = captureStdout();
      const target = toPageTarget(
        server.addTarget({ id: "mt-play", url: playUrl, title: "Arcane Play", page: mtPage })
      );
      await mtHandler(makeCommand("pack-build", { json: payloadJson, yes: true }), {
        profileFlag: "mtcompat",
        target,
        page: "play",
      });
      const resp = out.lastJson();
      expect(resp.ok).toBe(true);
      expect(resp.meta?.profile).toBe("mtcompat");
      expect(resp.meta?.action).toBe("packBuild");
      expect(resp.data).toMatchObject({
        status: "completed",
        profile: "mtcompat",
        targetMode: "world_items",
        createdCount: 1,
        updatedCount: 0,
      });
      expect(mtEnv.worldItems).toHaveLength(1);
    });
  });

  it("validates parsePackBuildInput required fields", async () => {
    await expect(parsePackBuildInput({ moduleId: "BAD UPPER", title: "X" })).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
  });
});
