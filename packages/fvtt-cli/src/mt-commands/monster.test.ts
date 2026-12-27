import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImportMonsterPayloadResult } from "@arcanedesk/monster-5etools";
import {
  createMonsterImportFoundryHandler,
  createMonsterImportMtHandler,
  parseMonsterImportInput,
  parseMonsterSearchInput,
  registerMonsterSearchCommand,
} from "./monster.js";
import { classifyUrl } from "../page-profile.js";
import type { PageTarget } from "../page-target.js";
import { createFakePage } from "../testing/fake-page.js";
import { fakePlayPage } from "../testing/fixtures/fake-play-page.js";
import { withFakeCdp } from "../testing/run-cli.js";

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

function mockMonsterPayload(
  overrides: Partial<ImportMonsterPayloadResult> = {}
): ImportMonsterPayloadResult {
  return {
    actorData: {
      name: "噬脑怪",
      type: "npc",
      system: {
        attributes: {
          hp: { value: 21, max: 21 },
          ac: { flat: 12 },
        },
        details: { cr: 2 },
      },
    },
    itemsData: [
      {
        name: "利爪",
        type: "weapon",
        system: {
          activities: {
            act1: { type: "attack" },
          },
        },
      },
      {
        name: "吞噬智力",
        type: "feat",
        system: {
          activities: {
            act2: { type: "save" },
          },
        },
      },
    ],
    spellNames: [],
    meta: {
      enName: "Intellect Devourer",
      zhName: "噬脑怪",
      source: "MM",
      origin: "https://5e.tools.example/bestiary-mm.json",
      fellBackToEnglish: false,
      targetFolder: "怪物",
    },
    ...overrides,
  };
}

function installFakeActorEnvironment(globals: Record<string, any>): {
  createdActors: Array<Record<string, any>>;
  createdFolders: Array<Record<string, any>>;
} {
  const createdActors: Array<Record<string, any>> = [];
  const createdFolders: Array<Record<string, any>> = [];
  const foldersList: Array<Record<string, any>> = [];

  if (!globals.game.folders) {
    globals.game.folders = foldersList;
  }

  globals.Folder = {
    create: async (data: Record<string, any>) => {
      const folder = { id: `folder-${createdFolders.length + 1}`, ...data };
      createdFolders.push(folder);
      foldersList.push(folder);
      return folder;
    },
  };

  globals.Actor = {
    create: async (actorData: Record<string, any>) => {
      const items: Array<Record<string, any>> = [];
      const actor: Record<string, any> = {
        id: `actor-${createdActors.length + 1}`,
        uuid: `Actor.actor-${createdActors.length + 1}`,
        name: actorData.name,
        folder: actorData.folder ?? null,
        items,
        createEmbeddedDocuments: async (_type: string, docs: Array<Record<string, any>>) => {
          items.push(...docs);
          return docs;
        },
      };
      createdActors.push(actor);
      return actor;
    },
  };

  return { createdActors, createdFolders };
}

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("monster-search", () => {
  it("finds monsters by Chinese alias and English query offline", async () => {
    const out = captureStdout();
    const program = new Command();
    registerMonsterSearchCommand(program);

    await program.parseAsync(["node", "cli", "monster-search", "--query", "噬脑怪"]);
    const zhResp = out.lastJson();
    expect(zhResp.ok).toBe(true);
    expect(zhResp.meta?.action).toBe("monster-search");
    expect(zhResp.meta?.offline).toBe(true);
    expect(zhResp.data.total).toBeGreaterThan(0);
    expect(
      zhResp.data.results.some((hit: any) => hit.en === "Intellect Devourer")
    ).toBe(true);

    out.lines.length = 0;
    await program.parseAsync([
      "node",
      "cli",
      "monster-search",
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

  it("supports --json-file and --out artifact output", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "arcanedesk-monster-search-"));
    tempDirs.push(tmp);
    const payloadFile = path.join(tmp, "query.json");
    const outFile = path.join(tmp, "results.json");
    await writeFile(
      payloadFile,
      JSON.stringify({ query: "Mind Flayer", source: "MM", limit: 2 }),
      "utf8"
    );

    const out = captureStdout();
    const program = new Command();
    registerMonsterSearchCommand(program);

    await program.parseAsync([
      "node",
      "cli",
      "monster-search",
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
  });

  it("rejects missing query with INPUT_INVALID", async () => {
    await expect(parseMonsterSearchInput({})).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
  });
});

describe("monster-import guards and input parsing", () => {
  it("parses --id, --name, --source, --target-folder and --json-file", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "arcanedesk-monster-import-"));
    tempDirs.push(tmp);
    const payloadFile = path.join(tmp, "import.json");
    await writeFile(
      payloadFile,
      JSON.stringify({
        id: "intellect-devourer_mm",
        targetFolder: "幽暗地域",
        overrides: { hp: 30 },
      }),
      "utf8"
    );

    const parsed = await parseMonsterImportInput({
      jsonFile: payloadFile,
      source: "MM",
    });
    expect(parsed).toEqual({
      id: "intellect-devourer_mm",
      source: "MM",
      targetFolder: "幽暗地域",
      overrides: { hp: 30 },
    });
  });

  it("rejects missing --id and --name", async () => {
    await expect(parseMonsterImportInput({ source: "MM" })).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
  });

  it("enforces --yes guard on both Foundry and mtcompat before fetching", async () => {
    const importSpy = vi.fn();
    const foundryHandler = createMonsterImportFoundryHandler({
      importMonsterPayload: importSpy,
    });
    const mtHandler = createMonsterImportMtHandler({
      importMonsterPayload: importSpy,
    });
    const dummyTarget = toPageTarget({
      id: "t1",
      title: "Foundry",
      url: "http://127.0.0.1:30000/game",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t1",
    });

    await expect(
      foundryHandler(makeCommand("monster-import", { id: "intellect-devourer_mm" }), {
        target: dummyTarget,
        endpoint: { host: "127.0.0.1", port: 9222 },
      })
    ).rejects.toMatchObject({ code: "INPUT_INVALID" });

    await expect(
      mtHandler(makeCommand("monster-import", { id: "intellect-devourer_mm" }), {
        profileFlag: "mtcompat",
        target: dummyTarget,
        page: "play",
      })
    ).rejects.toMatchObject({ code: "INPUT_INVALID" });

    expect(importSpy).not.toHaveBeenCalled();
  });

  it("enforces --no-gm guard on both Foundry and mtcompat before fetching", async () => {
    const importSpy = vi.fn();
    const foundryHandler = createMonsterImportFoundryHandler({
      importMonsterPayload: importSpy,
    });
    const mtHandler = createMonsterImportMtHandler({
      importMonsterPayload: importSpy,
    });
    const dummyTarget = toPageTarget({
      id: "t1",
      title: "Foundry",
      url: "http://127.0.0.1:30000/game",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t1",
    });

    await expect(
      foundryHandler(
        makeCommand("monster-import", { id: "intellect-devourer_mm", yes: true, gm: false }),
        {
          target: dummyTarget,
          endpoint: { host: "127.0.0.1", port: 9222 },
        }
      )
    ).rejects.toMatchObject({ code: "INPUT_INVALID" });

    await expect(
      mtHandler(
        makeCommand("monster-import", { id: "intellect-devourer_mm", yes: true, gm: false }),
        {
          profileFlag: "mtcompat",
          target: dummyTarget,
          page: "play",
        }
      )
    ).rejects.toMatchObject({ code: "INPUT_INVALID" });

    expect(importSpy).not.toHaveBeenCalled();
  });
});

describe("monster-import execution", () => {
  it("imports a monster on standard Foundry (/game) and returns a structured receipt", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "arcanedesk-monster-fvtt-"));
    tempDirs.push(tmp);
    const outFile = path.join(tmp, "receipt.json");

    const game = {
      ready: true,
      user: { isGM: true },
      folders: [] as Array<Record<string, any>>,
    };
    const gameUrl = "http://127.0.0.1:30000/game";
    const page = createFakePage({
      kind: "other",
      url: gameUrl,
      globals: { game },
    });
    const env = installFakeActorEnvironment(page.globals);

    const payload = mockMonsterPayload();
    const importSpy = vi.fn(async () => payload);
    const handler = createMonsterImportFoundryHandler({
      importMonsterPayload: importSpy,
    });

    await withFakeCdp([], async server => {
      const out = captureStdout();
      const target = toPageTarget(
        server.addTarget({ id: "fvtt-game", url: gameUrl, title: "Foundry VTT", page })
      );
      await handler(
        makeCommand("monster-import", {
          id: "intellect-devourer_mm",
          targetFolder: "怪物",
          yes: true,
          out: outFile,
        }),
        { target, endpoint: { host: "127.0.0.1", port: server.port } }
      );

        const resp = out.lastJson();
        expect(resp.ok).toBe(true);
        expect(resp.meta?.action).toBe("monsterImport");
        expect(resp.data).toMatchObject({
          status: "completed",
          profile: "foundry",
          actorUuid: "Actor.actor-1",
          name: "噬脑怪",
          source: "MM",
          origin: "https://5e.tools.example/bestiary-mm.json",
          itemCount: 2,
          activitiesCount: 2,
          fellBackToEnglish: false,
        });
        expect(resp.data.artifact).toBeDefined();
        expect(env.createdFolders).toHaveLength(1);
        expect(env.createdFolders[0]?.name).toBe("怪物");
        expect(env.createdActors).toHaveLength(1);
        expect(importSpy).toHaveBeenCalledWith({
          id: "intellect-devourer_mm",
          targetFolder: "怪物",
        });

        const saved = JSON.parse(await readFile(outFile, "utf8"));
        expect(saved.actorUuid).toBe("Actor.actor-1");
      }
    );
  });

  it("imports a monster on mtcompat (play.html) via pageEval and returns a structured receipt", async () => {
    const playUrl = "https://arcanemap.com/user-files/compat/play.html";
    const page = fakePlayPage({ url: playUrl });
    const env = installFakeActorEnvironment(page.globals);

    const payload = mockMonsterPayload({
      meta: {
        enName: "Intellect Devourer",
        source: "MM",
        origin: "https://5e.tools/data/bestiary/bestiary-mm.json",
        fellBackToEnglish: true,
        targetFolder: "怪物",
      },
    });
    const importSpy = vi.fn(async () => payload);
    const handler = createMonsterImportMtHandler({
      importMonsterPayload: importSpy,
    });

    await withFakeCdp([], async server => {
      const out = captureStdout();
      const target = toPageTarget(
        server.addTarget({ id: "mt-play", url: playUrl, title: "Arcane Play", page })
      );
        await handler(
          makeCommand("monster-import", {
            name: "噬脑怪",
            source: "MM",
            targetFolder: "怪物",
            yes: true,
          }),
          {
            profileFlag: "mtcompat",
            target,
            page: "play",
          }
        );

        const resp = out.lastJson();
        expect(resp.ok).toBe(true);
        expect(resp.meta?.profile).toBe("mtcompat");
        expect(resp.meta?.action).toBe("monsterImport");
        expect(resp.data).toMatchObject({
          status: "completed",
          profile: "mtcompat",
          actorUuid: "Actor.actor-1",
          name: "噬脑怪",
          source: "MM",
          origin: "https://5e.tools/data/bestiary/bestiary-mm.json",
          itemCount: 2,
          activitiesCount: 2,
          fellBackToEnglish: true,
        });
        expect(env.createdActors).toHaveLength(1);
      }
    );
  });

  it("rejects mtcompat non-play pages with PAGE_UNEXPECTED", async () => {
    const handler = createMonsterImportMtHandler();
    const dummyTarget = toPageTarget({
      id: "t-lobby",
      title: "Lobby",
      url: "https://arcanemap.com/lobby.html",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t-lobby",
    });

    await expect(
      handler(makeCommand("monster-import", { id: "goblin_mm", yes: true }), {
        profileFlag: "mtcompat",
        target: dummyTarget,
        page: "lobby",
      })
    ).rejects.toMatchObject({ code: "PAGE_UNEXPECTED" });
  });
});
