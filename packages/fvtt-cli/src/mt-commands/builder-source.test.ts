import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  builderSourceAttachFoundryHandler,
  builderSourceAttachHandler,
  isWritableHomebrewItemPack,
  normalizeBuilderSourcePlan,
  normalizePackCandidates,
  parseBuilderSourceAttachInput,
  resolveMtcompatPackTarget,
  type MtcompatPackCandidate,
} from "./builder-source.js";
import { classifyUrl } from "../page-profile.js";
import type { PageTarget } from "../page-target.js";
import { createFakePage } from "../testing/fake-page.js";
import { fakeLobbyPage } from "../testing/fixtures/fake-lobby-page.js";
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

function makeCommand(opts: Record<string, unknown>, globals: Record<string, unknown> = {}): Command {
  const command = new Command("builder-source-attach");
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

const ORIGINAL_PROFILE_OVERRIDES = process.env.ARCANE_FVTT_PROFILE_OVERRIDES;

afterEach(() => {
  vi.restoreAllMocks();
  if (ORIGINAL_PROFILE_OVERRIDES === undefined) delete process.env.ARCANE_FVTT_PROFILE_OVERRIDES;
  else process.env.ARCANE_FVTT_PROFILE_OVERRIDES = ORIGINAL_PROFILE_OVERRIDES;
});

describe("parseBuilderSourceAttachInput", () => {
  it("parses and deduplicates sourceUuids and accepts pack from JSON or CLI opts", () => {
    const fromJson = parseBuilderSourceAttachInput({
      sourceUuids: ["Item.aaa11111", "Item.aaa11111", "Item.bbb22222"],
      pack: "自创子职包",
      title: "自创子职包",
      version: "1.2.0",
    });
    expect(fromJson).toEqual({
      sourceUuids: ["Item.aaa11111", "Item.bbb22222"],
      pack: "自创子职包",
      title: "自创子职包",
      version: "1.2.0",
    });

    const fromOpt = parseBuilderSourceAttachInput(
      { sourceUuids: ["Item.aaa11111"] },
      { pack: "user-homebrew-camp-1.items" }
    );
    expect(fromOpt.pack).toBe("user-homebrew-camp-1.items");
  });

  it("rejects invalid sourceUuids and empty pack strings", () => {
    expect(() => parseBuilderSourceAttachInput({ sourceUuids: ["Actor.bad"] })).toThrow(
      /sourceUuids must be an array/
    );
    expect(() =>
      parseBuilderSourceAttachInput({ sourceUuids: ["Item.aaa11111"], pack: "   " })
    ).toThrow(/pack must be a non-empty string/);
  });
});

describe("mtcompat pack candidate filtering and resolution", () => {
  const mixedCandidates: MtcompatPackCandidate[] = [
    {
      collectionId: "dnd5e.items",
      title: "自创子职包",
      documentType: "Item",
      locked: false,
    },
    {
      collectionId: "user-phb.items",
      title: "Homebrew",
      documentType: "Item",
      locked: false,
    },
    {
      collectionId: "user-homebrew-locked.items",
      title: "自创子职包",
      documentType: "Item",
      locked: true,
    },
    {
      collectionId: "user-homebrew-actors.actors",
      title: "自创子职包",
      documentType: "Actor",
      locked: false,
    },
    {
      collectionId: "user-homebrew-subclasses.items",
      moduleId: "user-homebrew-subclasses",
      title: "自创子职包",
      label: "自创子职包",
      documentType: "Item",
      locked: false,
    },
    {
      collectionId: "user-homebrew-camp-1.items",
      moduleId: "user-homebrew-camp-1",
      title: "Homebrew Builder Sources",
      documentType: "Item",
      locked: false,
    },
  ];

  it("identifies only writable user-homebrew-* Item packs", () => {
    expect(mixedCandidates.filter(isWritableHomebrewItemPack).map(p => p.collectionId)).toEqual([
      "user-homebrew-subclasses.items",
      "user-homebrew-camp-1.items",
    ]);
  });

  it("matches an existing writable user-homebrew-* pack by exact collectionId", () => {
    const resolved = resolveMtcompatPackTarget(
      { sourceUuids: ["Item.aaa11111"], pack: "user-homebrew-subclasses.items" },
      mixedCandidates,
      "camp-1"
    );
    expect(resolved).toEqual({
      mode: "existing",
      matchedBy: "collectionId",
      collectionId: "user-homebrew-subclasses.items",
      moduleId: "homebrew-subclasses",
      title: "自创子职包",
      autoCreated: false,
    });
  });

  it("matches an existing writable user-homebrew-* pack by display title/label and ignores locked/Actor/builtin packs", () => {
    const byPackDisplay = resolveMtcompatPackTarget(
      { sourceUuids: ["Item.aaa11111"], pack: "自创子职包" },
      mixedCandidates,
      "camp-1"
    );
    expect(byPackDisplay).toEqual({
      mode: "existing",
      matchedBy: "title",
      collectionId: "user-homebrew-subclasses.items",
      moduleId: "homebrew-subclasses",
      title: "自创子职包",
      autoCreated: false,
    });

    const byPartialTitle = resolveMtcompatPackTarget(
      { sourceUuids: ["Item.aaa11111"], pack: "Homebrew" },
      mixedCandidates,
      "camp-1"
    );
    expect(byPartialTitle).toEqual({
      mode: "existing",
      matchedBy: "title",
      collectionId: "user-homebrew-camp-1.items",
      moduleId: "homebrew-camp-1",
      title: "Homebrew Builder Sources",
      autoCreated: false,
    });
  });

  it("defaults to an existing campaign writable user-homebrew-* pack when pack/moduleId/title are omitted", () => {
    const resolved = resolveMtcompatPackTarget(
      { sourceUuids: ["Item.aaa11111"] },
      mixedCandidates,
      "camp-1"
    );
    expect(resolved).toEqual({
      mode: "existing",
      matchedBy: "default",
      collectionId: "user-homebrew-camp-1.items",
      moduleId: "homebrew-camp-1",
      title: "Homebrew Builder Sources",
      autoCreated: false,
    });
  });

  it("auto-creates a clean homebrew-* module when no writable user-homebrew-* pack exists", () => {
    const nonWritableOnly = mixedCandidates.slice(0, 4);

    const omitted = resolveMtcompatPackTarget(
      { sourceUuids: ["Item.aaa11111"] },
      nonWritableOnly,
      "camp-9"
    );
    expect(omitted).toEqual({
      mode: "auto-create",
      matchedBy: "auto-create",
      collectionId: "user-homebrew-camp-9.items",
      moduleId: "homebrew-camp-9",
      title: "Homebrew Builder Sources",
      autoCreated: true,
    });

    const chineseName = resolveMtcompatPackTarget(
      { sourceUuids: ["Item.aaa11111"], pack: "自创子职包" },
      nonWritableOnly,
      "camp-9"
    );
    expect(chineseName).toEqual({
      mode: "auto-create",
      matchedBy: "auto-create",
      collectionId: "user-homebrew-camp-9.items",
      moduleId: "homebrew-camp-9",
      title: "自创子职包",
      autoCreated: true,
    });

    const asciiName = resolveMtcompatPackTarget(
      { sourceUuids: ["Item.aaa11111"], pack: "Starforged Subclasses" },
      nonWritableOnly,
      "camp-9"
    );
    expect(asciiName).toEqual({
      mode: "auto-create",
      matchedBy: "auto-create",
      collectionId: "user-homebrew-starforged-subclasses.items",
      moduleId: "homebrew-starforged-subclasses",
      title: "Starforged Subclasses",
      autoCreated: true,
    });
  });

  it("normalizes lobbyPacksList module trees into pack candidates", () => {
    const normalized = normalizePackCandidates({
      modules: [
        {
          moduleId: "user-homebrew-camp-1",
          title: "自创子职包",
          packs: [
            {
              packId: "user-homebrew-camp-1.items",
              label: "自创子职包",
              type: "Item",
            },
          ],
        },
      ],
    });
    expect(normalized).toEqual([
      {
        collectionId: "user-homebrew-camp-1.items",
        moduleId: "user-homebrew-camp-1",
        title: "自创子职包",
        label: "自创子职包",
        documentType: "Item",
        locked: false,
        writable: true,
      },
    ]);
  });

  it("derives packIds from dump.packs when plan.packIds is omitted", () => {
    const normalized = normalizeBuilderSourcePlan(
      {
        plan: { campaignId: "camp-1" },
        dump: {
          moduleId: "homebrew-camp-1",
          title: "自创子职包",
          packs: [{ name: "items", type: "Item", entries: [] }],
        },
      },
      { sourceUuids: ["Item.aaa11111"], moduleId: "homebrew-camp-1" }
    );
    expect(normalized.packIds).toEqual(["user-homebrew-camp-1.items"]);
    expect(normalized.campaignId).toBe("camp-1");
  });
});

describe("builderSourceAttachHandler (mtcompat integration)", () => {
  async function setupMtcompat(
    server: Parameters<Parameters<typeof withFakeCdp>[1]>[0],
    options: {
      campaignId?: string;
      playPacks?: Array<Record<string, any>>;
      alreadyAttachedPackIds?: string[];
    } = {}
  ) {
    const campaignId = options.campaignId ?? "camp-1";
    process.env.ARCANE_FVTT_PROFILE_OVERRIDES = JSON.stringify({ [server.origin]: "mtcompat" });
    const playUrl = `${server.origin}/user-files/compat/play.html?campaign=${campaignId}`;
    const lobbyUrl = `${server.origin}/user-files/compat/lobby.html`;
    const playPage = fakePlayPage({ url: playUrl });
    const lobbyPage = fakeLobbyPage({ url: lobbyUrl });
    const target = server.addTarget({
      id: "play",
      url: playUrl,
      title: "Arcane Play",
      page: playPage,
    });

    if (options.playPacks) {
      playPage.globals.game.packs = options.playPacks;
    }

    const lobbyService = lobbyPage.globals.__MT_LOBBY_SERVICE__;
    if (options.alreadyAttachedPackIds) {
      const origGet = lobbyService.lobbyCampaignPacksGet.bind(lobbyService);
      lobbyService.lobbyCampaignPacksGet = async (args: Record<string, any>) => {
        const res = await origGet(args);
        return {
          ...res,
          refs: [
            ...(Array.isArray(res.refs) ? res.refs : []),
            ...options.alreadyAttachedPackIds!.map(packId => ({
              packId,
              ownerPid: "user-gm",
              missing: false,
            })),
          ],
        };
      };
    }

    let lastImportArgs: Record<string, any> | null = null;
    lobbyService.builderSourceImportStart = async (args: Record<string, any>) => {
      lobbyService.__calls.push({ action: "builderSourceImportStart", args });
      lastImportArgs = args;
      const modId = String(args.moduleId ?? args.dump?.moduleId ?? "homebrew-builder").replace(
        /^user-/,
        ""
      );
      return {
        jobId: "job-42",
        packIds: [`user-${modId}.items`],
        campaignId,
      };
    };
    lobbyService.lobbyImportStatus = async (args: Record<string, any>) => {
      const modId = String(
        lastImportArgs?.moduleId ?? lastImportArgs?.dump?.moduleId ?? "homebrew-builder"
      ).replace(/^user-/, "");
      return {
        jobId: String(args?.jobId ?? "job-42"),
        phase: "succeeded",
        status: "succeeded",
        terminal: true,
        failureCount: 0,
        failures: [],
        warnings: [],
        report: { kind: "module", succeeded: 1, failed: 0, packIds: [`user-${modId}.items`] },
      };
    };

    const planCalls: Array<Record<string, any>> = [];
    const originalRuntime = playPage.globals.__MT_AGENT_RUNTIME__;
    playPage.globals.__MT_AGENT_RUNTIME__ = async (
      action: string,
      args: Record<string, any>,
      runtimeOpts: unknown
    ) => {
      if (action === "builderSourcePlan") {
        planCalls.push(args);
        const modId = String(args.moduleId ?? "homebrew-builder");
        return {
          status: "completed",
          plan: {
            campaignId,
            packIds: [`user-${modId}.items`],
            packCount: 1,
            dump: {
              kind: "module",
              moduleId: modId,
              title: args.title ?? "Homebrew Builder Sources",
              version: args.version ?? "1.0.0",
              packs: [{ name: "items", type: "Item", entries: [] }],
            },
          },
        };
      }
      return originalRuntime(action, args, runtimeOpts);
    };

    playPage.globals.__MT_PLAY_EXIT__ = {
      version: 1,
      async navigateToLobby() {
        target.page = lobbyPage;
        server.navigate("play", lobbyUrl);
        return { status: "completed" };
      },
    };
    const origSetUrl = lobbyPage.setUrl.bind(lobbyPage);
    lobbyPage.setUrl = (url: string) => {
      origSetUrl(url);
      if (url === playUrl && target.page !== playPage) {
        target.page = playPage;
      }
    };

    return { target, playPage, lobbyPage, lobbyService, planCalls };
  }

  it("reuses an existing writable user-homebrew-* pack by exact collectionId", async () => {
    await withFakeCdp([], async server => {
      const { target, lobbyService, planCalls } = await setupMtcompat(server, {
        playPacks: [
          {
            collection: "user-homebrew-subclasses.items",
            title: "自创子职包",
            documentName: "Item",
            locked: false,
            metadata: { id: "user-homebrew-subclasses.items", packageName: "user-homebrew-subclasses", type: "Item", label: "自创子职包" },
          },
        ],
        alreadyAttachedPackIds: ["user-homebrew-subclasses.items"],
      });

      const out = captureStdout();
      try {
        const command = makeCommand({
          json: JSON.stringify({
            sourceUuids: ["Item.sub-1"],
            pack: "user-homebrew-subclasses.items",
          }),
          yes: true,
        });
        await builderSourceAttachHandler(command, {
          profileFlag: "mtcompat",
          target: toPageTarget(target),
          page: "play",
        });

        const payload = out.lastJson();
        expect(payload.ok).toBe(true);
        expect(payload.data.moduleId).toBe("homebrew-subclasses");
        expect(payload.data.packResolution).toEqual({
          mode: "existing",
          matchedBy: "collectionId",
          collectionId: "user-homebrew-subclasses.items",
          moduleId: "homebrew-subclasses",
          title: "自创子职包",
          autoCreated: false,
        });
        expect(planCalls[0]).toEqual({
          sourceUuids: ["Item.sub-1"],
          moduleId: "homebrew-subclasses",
          title: "自创子职包",
        });
        // Already attached to campaign -> no redundant campaign pack update needed.
        expect(lobbyService.__getCalls("lobbyCampaignPacksUpdate")).toHaveLength(0);
      } finally {
        out.restore();
      }
    });
  });

  it("matches an existing writable user-homebrew-* pack by display name and ignores locked/Actor/builtin packs", async () => {
    await withFakeCdp([], async server => {
      const { target, planCalls } = await setupMtcompat(server, {
        playPacks: [
          {
            collection: "dnd5e.items",
            title: "自创子职包",
            documentName: "Item",
            locked: false,
          },
          {
            collection: "user-homebrew-locked.items",
            title: "自创子职包",
            documentName: "Item",
            locked: true,
          },
          {
            collection: "user-homebrew-npcs.actors",
            title: "自创子职包",
            documentName: "Actor",
            locked: false,
          },
          {
            collection: "user-homebrew-subclasses.items",
            title: "自创子职包",
            documentName: "Item",
            locked: false,
            metadata: { label: "自创子职包", type: "Item" },
          },
        ],
      });

      const out = captureStdout();
      try {
        const command = makeCommand({
          json: JSON.stringify({
            sourceUuids: ["Item.sub-2"],
            pack: "自创子职包",
          }),
          yes: true,
        });
        await builderSourceAttachHandler(command, {
          profileFlag: "mtcompat",
          target: toPageTarget(target),
          page: "play",
        });

        const payload = out.lastJson();
        expect(payload.ok).toBe(true);
        expect(payload.data.packResolution).toEqual({
          mode: "existing",
          matchedBy: "title",
          collectionId: "user-homebrew-subclasses.items",
          moduleId: "homebrew-subclasses",
          title: "自创子职包",
          autoCreated: false,
        });
        expect(planCalls[0]).toEqual({
          sourceUuids: ["Item.sub-2"],
          moduleId: "homebrew-subclasses",
          title: "自创子职包",
        });
      } finally {
        out.restore();
      }
    });
  });

  it("auto-creates and attaches a user-homebrew-* pack in a single call when none exists", async () => {
    await withFakeCdp([], async server => {
      const { target, lobbyService, planCalls } = await setupMtcompat(server, {
        campaignId: "camp-1",
        playPacks: [],
      });

      const out = captureStdout();
      try {
        const command = makeCommand({
          json: JSON.stringify({
            sourceUuids: ["Item.new-sub-1"],
          }),
          yes: true,
        });
        await builderSourceAttachHandler(command, {
          profileFlag: "mtcompat",
          target: toPageTarget(target),
          page: "play",
        });

        const payload = out.lastJson();
        expect(payload.ok).toBe(true);
        expect(payload.data.packIds).toEqual(["user-homebrew-camp-1.items"]);
        expect(payload.data.packResolution).toEqual({
          mode: "auto-create",
          matchedBy: "auto-create",
          collectionId: "user-homebrew-camp-1.items",
          moduleId: "homebrew-camp-1",
          title: "Homebrew Builder Sources",
          autoCreated: true,
        });
        expect(planCalls[0]).toEqual({
          sourceUuids: ["Item.new-sub-1"],
          moduleId: "homebrew-camp-1",
          title: "Homebrew Builder Sources",
        });
        const updateCalls = lobbyService.__getCalls("lobbyCampaignPacksUpdate");
        expect(updateCalls).toHaveLength(1);
        expect(updateCalls[0].args).toMatchObject({
          campaignId: "camp-1",
          add: ["user-homebrew-camp-1.items"],
          remove: [],
        });
      } finally {
        out.restore();
      }
    });
  });

  it("preserves --dry-run, --yes, and --no-gm safety guards", async () => {
    const dummyCtx = {
      profileFlag: "mtcompat" as const,
      target: toPageTarget({
        id: "play",
        title: "Play",
        url: "http://127.0.0.1:9222/user-files/compat/play.html?campaign=camp-1",
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/play",
      }),
      page: "play" as const,
    };
    const json = JSON.stringify({ sourceUuids: ["Item.guard-1"] });

    await expect(
      builderSourceAttachHandler(makeCommand({ json, yes: true, dryRun: true }), dummyCtx)
    ).rejects.toThrow(/mutually exclusive/);

    await expect(
      builderSourceAttachHandler(makeCommand({ json }), dummyCtx)
    ).rejects.toThrow(/--yes/);

    await expect(
      builderSourceAttachHandler(makeCommand({ json, yes: true, gm: false }), dummyCtx)
    ).rejects.toThrow(/--no-gm/);
  });
});

describe("builderSourceAttachFoundryHandler (Foundry /game regression)", () => {
  function createFakeFoundryPage(url: string) {
    const featureItem = {
      id: "feat1234",
      uuid: "Item.feat1234",
      name: "Starlight Strike",
      type: "feat",
      system: { identifier: "starlight-strike" },
      toObject() {
        return {
          _id: this.id,
          name: this.name,
          type: this.type,
          system: JSON.parse(JSON.stringify(this.system)),
        };
      },
    };
    const subclassItem = {
      id: "sub12345",
      uuid: "Item.sub12345",
      name: "Path of the Starforged",
      type: "subclass",
      system: {
        identifier: "starforged",
        classIdentifier: "barbarian",
        advancement: [
          {
            type: "ItemGrant",
            configuration: { items: [{ uuid: "Item.feat1234" }] },
          },
        ],
      },
      toObject() {
        return {
          _id: this.id,
          name: this.name,
          type: this.type,
          system: JSON.parse(JSON.stringify(this.system)),
        };
      },
    };

    const createdPacks = new Map<string, any>();
    const packs = {
      get: (id: string) => createdPacks.get(id) ?? null,
      values: () => createdPacks.values(),
    };

    const itemsList = [subclassItem, featureItem];
    const items = {
      get: (id: string) => itemsList.find(i => i.id === id || i.uuid === id) ?? null,
      find: (fn: (i: any) => boolean) => itemsList.find(fn),
      values: () => itemsList.values(),
    };

    const page = createFakePage({
      kind: "other",
      url,
      globals: {
        game: {
          ready: true,
          user: { id: "gm-1", isGM: true },
          items,
          packs,
        },
        foundry: {
          documents: {
            collections: {
              CompendiumCollection: {
                async createCompendium(meta: Record<string, any>) {
                  const id = `${meta.package}.${meta.name}`;
                  const docs: any[] = [];
                  const pack = {
                    collection: id,
                    metadata: { ...meta, id },
                    locked: false,
                    async configure() {
                      return this;
                    },
                    async getDocuments() {
                      return docs;
                    },
                    async createDocuments(newDocs: any[]) {
                      docs.push(...newDocs);
                      return newDocs;
                    },
                    async updateDocuments(updates: any[]) {
                      for (const u of updates) {
                        const idx = docs.findIndex(d => d._id === u._id);
                        if (idx >= 0) docs[idx] = u;
                      }
                      return updates;
                    },
                    async getIndex() {
                      return docs;
                    },
                    __docs: docs,
                  };
                  createdPacks.set(id, pack);
                  return pack;
                },
              },
            },
          },
        },
      },
    });
    return { page, createdPacks };
  }

  it("supports --dry-run and --yes on standard Foundry /game without regression", async () => {
    await withFakeCdp([], async server => {
      const url = `${server.origin}/game`;
      const { page, createdPacks } = createFakeFoundryPage(url);
      const target = server.addTarget({ id: "foundry", url, title: "Foundry", page });
      const ctx = {
        endpoint: { host: "127.0.0.1", port: server.port },
        target: toPageTarget(target),
      };

      const dryOut = captureStdout();
      try {
        await builderSourceAttachFoundryHandler(
          makeCommand({
            json: JSON.stringify({ sourceUuids: ["Item.sub12345"] }),
            dryRun: true,
          }),
          ctx
        );
        const dryJson = dryOut.lastJson();
        expect(dryJson.ok).toBe(true);
        expect(dryJson.data).toMatchObject({
          status: "completed",
          dryRun: true,
          profile: "foundry",
          packId: "world.homebrew-builder",
        });
        expect(dryJson.data.items).toHaveLength(2);
        expect(createdPacks.size).toBe(0);
      } finally {
        dryOut.restore();
      }

      const writeOut = captureStdout();
      try {
        await builderSourceAttachFoundryHandler(
          makeCommand({
            json: JSON.stringify({ sourceUuids: ["Item.sub12345"] }),
            yes: true,
          }),
          ctx
        );
        const writeJson = writeOut.lastJson();
        expect(writeJson.ok).toBe(true);
        expect(writeJson.data).toMatchObject({
          status: "completed",
          profile: "foundry",
          packId: "world.homebrew-builder",
          publishedCount: 2,
        });
        const pack = createdPacks.get("world.homebrew-builder");
        expect(pack).toBeTruthy();
        const publishedSub = pack.__docs.find((d: any) => d._id === "sub12345");
        expect(publishedSub.system.advancement[0].configuration.items[0].uuid).toBe(
          "Compendium.world.homebrew-builder.Item.feat1234"
        );
      } finally {
        writeOut.restore();
      }
    });
  });
});
