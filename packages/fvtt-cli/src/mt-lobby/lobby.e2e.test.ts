import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { urlDigest } from "../page-profile.js";
import type { FakeCdpServer } from "../testing/fake-cdp-server.js";
import type { FakePage } from "../testing/fake-page.js";
import { fakeLobbyPage } from "../testing/fixtures/fake-lobby-page.js";
import { fakePlayPage } from "../testing/fixtures/fake-play-page.js";
import { createTestZip } from "../testing/fixtures/zip.js";
import { runCli, withFakeCdp } from "../testing/run-cli.js";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));
const directories: string[] = [];

vi.setConfig({ testTimeout: 40000 });

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "arcane-lobby-e2e-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

interface LobbyTarget {
  url: string;
  page: FakePage;
  service: Record<string, any>;
}

function addLobby(
  server: FakeCdpServer,
  options: { auth?: boolean; service?: "stub" | "none" } = {},
  id = "lobby"
): LobbyTarget {
  const url = `${server.origin}/user-files/compat/lobby.html`;
  const page = fakeLobbyPage({ url, ...options });
  server.addTarget({ id, url, title: "Arcane Lobby", page });
  return { url, page, service: page.globals.__MT_LOBBY_SERVICE__ };
}

function addPlay(
  server: FakeCdpServer,
  options: { campaign?: string | null } = {},
  id = "play"
): { url: string; page: FakePage } {
  const campaign = options.campaign === null ? "" : `?campaign=${options.campaign ?? "c1"}`;
  const url = `${server.origin}/user-files/compat/play.html${campaign}`;
  const page = fakePlayPage({ url });
  server.addTarget({ id, url, title: "Arcane Play", page });
  return { url, page };
}

async function run(
  server: FakeCdpServer,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; stdin?: string } = {}
) {
  return runCli(args, {
    port: server.port,
    cwd: options.cwd ?? packageDirectory,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error("timed out waiting for test condition");
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

async function dryRunWorld(
  server: FakeCdpServer,
  directory: string,
  extra: string[] = []
) {
  return run(
    server,
    [
      "lobby-import-start",
      "--dry-run",
      "--json",
      json({ sourcePath: "world.zip", ruleset: "2024" }),
      ...extra,
    ],
    { cwd: directory }
  );
}

describe("lobby-rulesets", () => {
  it("lists rulesets with lobby metadata", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const result = await run(server, ["lobby-rulesets"]);
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
      expect(result.json.meta).toMatchObject({ profile: "mtcompat", page: "lobby" });
      expect(result.json.meta.action).toBe("lobbyRulesetsList");
      expect(result.json.data.rulesets).toEqual([
        { id: "2014", label: "D&D 5e (2014)", system: "dnd5e" },
        { id: "2024", label: "D&D 5e (2024)", system: "dnd5e" },
        { id: "coc7", label: "Call of Cthulhu 7e", system: "coc7" },
      ]);
    });
  });

  it("requires auth and the lobby service", async () => {
    await withFakeCdp([], async server => {
      addLobby(server, { auth: false });
      const noAuth = await run(server, ["lobby-rulesets"]);
      expect(noAuth.code).toBe(1);
      expect(noAuth.json.error.code).toBe("LOGIN_REQUIRED");
    });
    await withFakeCdp([], async server => {
      addLobby(server, { service: "none" });
      const noService = await run(server, ["lobby-rulesets"]);
      expect(noService.code).toBe(1);
      expect(noService.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
    });
  });

  it("rejects a play-only browser", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const result = await run(server, ["lobby-rulesets"]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("TARGET_UNAVAILABLE");
    });
  });
});

describe("lobby-campaigns", () => {
  it("paginates campaigns", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const result = await run(server, ["lobby-campaigns", "--limit", "2"]);
      expect(result.code).toBe(0);
      expect(result.json.data.campaigns).toHaveLength(2);
      expect(result.json.data.total).toBe(3);
      expect(result.json.data.limit).toBe(2);
      expect(result.json.data.nextCursor).toBe("2");
    });
  });
});

describe("lobby-import-start dry-run", () => {
  it("prints the plan summary, never starts a job, and hides preparationId", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      const zip = await createTestZip(directory, "world.zip", 128);

      const result = await dryRunWorld(server, directory);
      expect(result.code).toBe(0);
      expect(result.json.data).toMatchObject({
        dryRun: true,
        kind: "world",
        filename: "world.zip",
        size: 128,
        sha256: zip.sha256,
      });
      expect(result.json.data.planSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(result.json.data.planSummary.totals.entries).toBe(3);
      expect(result.stdout).not.toContain("preparationId");
      expect(result.stdout).not.toContain(directory);
      expect(lobby.service.__getCalls("lobbyImportRun")).toHaveLength(0);
    });
  });

  it("writes the complete plan with --out", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 64);
      const out = join(directory, "plan.json");
      const result = await dryRunWorld(server, directory, ["--out", out]);
      expect(result.code).toBe(0);
      expect(result.json.data.artifact.path).toBe(out);
      const plan = JSON.parse(await readFile(out, "utf8"));
      expect(plan.kind).toBe("world");
      expect(plan.totals.entries).toBe(3);
      expect(plan.file.name).toBe("world.zip");
      expect(plan.file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(plan)).not.toContain("preparationId");
    });
  });

  it("enforces the file fence and local validation", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const directory = await tempDirectory();
      const outside = await tempDirectory();
      const outsideZip = await createTestZip(outside, "world.zip", 32);
      await writeFile(join(directory, "notes.txt"), "hello");
      await writeFile(join(directory, "empty.zip"), "");

      const outsideResult = await run(
        server,
        [
          "lobby-import-start",
          "--dry-run",
          "--json",
          json({ sourcePath: outsideZip.path, ruleset: "2024" }),
        ],
        { cwd: directory }
      );
      expect(outsideResult.json.error.code).toBe("FILE_OUTSIDE_FENCE");
      expect(outsideResult.stdout).not.toContain(outside);

      const nonZip = await run(
        server,
        [
          "lobby-import-start",
          "--dry-run",
          "--json",
          json({ sourcePath: "notes.txt", ruleset: "2024" }),
        ],
        { cwd: directory }
      );
      expect(nonZip.json.error.code).toBe("INPUT_INVALID");

      const empty = await run(
        server,
        [
          "lobby-import-start",
          "--dry-run",
          "--json",
          json({ sourcePath: "empty.zip", ruleset: "2024" }),
        ],
        { cwd: directory }
      );
      expect(empty.json.error.code).toBe("FILE_EMPTY");
    });
  });

  it("requires a supported ruleset for world imports and normalizes collection", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 32);
      await createTestZip(directory, "module-2000.zip", 32);

      const unsupported = await run(
        server,
        [
          "lobby-import-start",
          "--dry-run",
          "--json",
          json({ sourcePath: "world.zip", ruleset: "shadowrun" }),
        ],
        { cwd: directory }
      );
      expect(unsupported.json.error.code).toBe("INPUT_INVALID");

      const missingRuleset = await run(
        server,
        [
          "lobby-import-start",
          "--dry-run",
          "--json",
          json({ sourcePath: "world.zip" }),
        ],
        { cwd: directory }
      );
      expect(missingRuleset.json.error.code).toBe("INPUT_INVALID");

      const collection = await run(
        server,
        [
          "lobby-import-start",
          "--dry-run",
          "--json",
          json({ sourcePath: "module-2000.zip", expectedKind: "collection" }),
        ],
        { cwd: directory }
      );
      expect(collection.code).toBe(0);
      expect(collection.json.data.kind).toBe("module");
      expect(collection.json.data.planSummary.totals.entries).toBe(2000);
      const inspect = lobby.service.__getCalls("lobbyImportInspect")[0];
      expect(inspect.args.expectedKind).toBe("module");
    });
  });
});

describe("lobby-import-start run", () => {
  it("binds the plan hash and starts exactly one job", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 80);
      const dry = await dryRunWorld(server, directory);
      const hash = dry.json.data.planSha256 as string;
      lobby.service.__resetCalls();

      const result = await run(
        server,
        [
          "lobby-import-start",
          "--yes",
          "--expected-plan-sha256",
          hash,
          "--json",
          json({ sourcePath: "world.zip", ruleset: "2024" }),
        ],
        { cwd: directory }
      );
      expect(result.code).toBe(0);
      expect(result.json.data).toMatchObject({
        jobStarted: true,
        jobId: expect.stringMatching(/^job-/),
        planSha256: hash,
        target: { id: "lobby", urlDigest: urlDigest(lobby.url) },
      });
      expect(lobby.service.__getCalls("lobbyImportRun")).toHaveLength(1);
      expect(result.stdout).not.toContain("preparationId");
    });
  });

  it("reports PLAN_CHANGED without starting a job when the file changed", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 80);
      const dry = await dryRunWorld(server, directory);
      const hash = dry.json.data.planSha256 as string;

      await writeFile(join(directory, "world.zip"), Buffer.alloc(96, 0x42));
      lobby.service.__resetCalls();
      const result = await run(
        server,
        [
          "lobby-import-start",
          "--yes",
          "--expected-plan-sha256",
          hash,
          "--json",
          json({ sourcePath: "world.zip", ruleset: "2024" }),
        ],
        { cwd: directory }
      );
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("PLAN_CHANGED");
      expect(result.json.error.details.jobStarted).toBe(false);
      expect(lobby.service.__getCalls("lobbyImportRun")).toHaveLength(0);
    });
  });

  it("validates the dry-run/yes contract", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 32);
      const input = json({ sourcePath: "world.zip", ruleset: "2024" });

      const both = await run(
        server,
        ["lobby-import-start", "--dry-run", "--yes", "--json", input],
        { cwd: directory }
      );
      expect(both.json.error.code).toBe("INPUT_INVALID");

      const missingHash = await run(
        server,
        ["lobby-import-start", "--yes", "--json", input],
        { cwd: directory }
      );
      expect(missingHash.json.error.code).toBe("INPUT_INVALID");

      const neither = await run(server, ["lobby-import-start", "--json", input], {
        cwd: directory,
      });
      expect(neither.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("reports JOB_INDETERMINATE when Run is dropped after dispatch", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 80);
      const dry = await dryRunWorld(server, directory);
      const hash = dry.json.data.planSha256 as string;

      const service = lobby.service;
      const originalInspect = service.lobbyImportInspect.bind(service);
      service.lobbyImportInspect = async (args: unknown) => {
        service.__INSPECT_PAUSED__ = true;
        while (!service.__INSPECT_RELEASE__) await sleep(5);
        return originalInspect(args);
      };

      const pending = run(
        server,
        [
          "lobby-import-start",
          "--yes",
          "--expected-plan-sha256",
          hash,
          "--json",
          json({ sourcePath: "world.zip", ruleset: "2024" }),
        ],
        { cwd: directory }
      );
      await waitFor(() => service.__INSPECT_PAUSED__ === true);
      server.dropAfterNextDispatch("lobby");
      service.__INSPECT_RELEASE__ = true;
      const result = await pending;
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("JOB_INDETERMINATE");
      expect(result.json.error.retry).toBe(false);
    });
  });
});

describe("lobby-import-start --wait", () => {
  it("waits for a scripted success", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 64);
      const dry = await dryRunWorld(server, directory);
      const hash = dry.json.data.planSha256 as string;
      lobby.service.__setJobScript({ phases: ["running", "succeeded"] });

      const result = await run(
        server,
        [
          "lobby-import-start",
          "--yes",
          "--expected-plan-sha256",
          hash,
          "--json",
          json({ sourcePath: "world.zip", ruleset: "2024" }),
          "--wait",
          "5",
        ],
        { cwd: directory }
      );
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
      expect(result.json.data.waited.status).toBe("succeeded");
      expect(result.json.data.waitTimedOut).toBeUndefined();
    });
  });

  it("reports IMPORT_FAILED with a bounded sample and a complete --out report", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 64);
      const twoThousand = await createTestZip(directory, "world-2000.zip", 64);
      const dry = await run(
        server,
        [
          "lobby-import-start",
          "--dry-run",
          "--json",
          json({ sourcePath: "world-2000.zip", ruleset: "2024" }),
        ],
        { cwd: directory }
      );
      expect(dry.json.data.planSummary.totals.entries).toBe(2000);
      expect(twoThousand.size).toBe(64);

      const hash = dry.json.data.planSha256 as string;
      lobby.service.__setJobScript({ phases: ["running", "failed"], failures: 60 });
      const report = join(directory, "report.json");
      const result = await run(
        server,
        [
          "lobby-import-start",
          "--yes",
          "--expected-plan-sha256",
          hash,
          "--json",
          json({ sourcePath: "world-2000.zip", ruleset: "2024" }),
          "--wait",
          "5",
          "--out",
          report,
        ],
        { cwd: directory }
      );
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("IMPORT_FAILED");
      expect(result.json.error.details.failureSample.length).toBeLessThanOrEqual(5);
      expect(result.json.error.details.failureCount).toBe(60);
      const saved = JSON.parse(await readFile(report, "utf8"));
      expect(saved.report.failures).toHaveLength(60);
      expect(saved.failures).toHaveLength(50);
    });
  });

  it("returns ok with waitTimedOut for a long-running job", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 64);
      const dry = await dryRunWorld(server, directory);
      const hash = dry.json.data.planSha256 as string;
      lobby.service.__setJobScript({ phases: ["running"] });

      const result = await run(
        server,
        [
          "lobby-import-start",
          "--yes",
          "--expected-plan-sha256",
          hash,
          "--json",
          json({ sourcePath: "world.zip", ruleset: "2024" }),
          "--wait",
          "1",
        ],
        { cwd: directory }
      );
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
      expect(result.json.data.waitTimedOut).toBe(true);
      expect(result.json.data.waited.status).toBe("running");
    });
  });
});

describe("lobby-import-job", () => {
  it("finds the same job in a new process and rejects a stale digest", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const directory = await tempDirectory();
      await createTestZip(directory, "world.zip", 64);
      const dry = await dryRunWorld(server, directory);
      const hash = dry.json.data.planSha256 as string;
      lobby.service.__setJobScript({ phases: ["running", "succeeded"] });
      const started = await run(
        server,
        [
          "lobby-import-start",
          "--yes",
          "--expected-plan-sha256",
          hash,
          "--json",
          json({ sourcePath: "world.zip", ruleset: "2024" }),
          "--wait",
          "5",
        ],
        { cwd: directory }
      );
      expect(started.code).toBe(0);
      const jobId = started.json.data.jobId as string;

      const status = await run(server, [
        "lobby-import-job",
        "--job-id",
        jobId,
        "--expected-url-digest",
        urlDigest(lobby.url),
        "--action",
        "status",
      ]);
      expect(status.code).toBe(0);
      expect(status.json.data).toMatchObject({
        jobId,
        status: "succeeded",
        terminal: true,
      });

      const wrongDigest = await run(server, [
        "lobby-import-job",
        "--job-id",
        jobId,
        "--expected-url-digest",
        "sha256:" + "0".repeat(64),
        "--action",
        "status",
      ]);
      expect(wrongDigest.json.error.code).toBe("TARGET_CHANGED");

      const unknown = await run(server, [
        "lobby-import-job",
        "--job-id",
        "job-unknown",
        "--expected-url-digest",
        urlDigest(lobby.url),
        "--action",
        "status",
      ]);
      expect(unknown.json.error.code).toBe("JOB_NOT_FOUND");
    });
  });

  it("requires --yes to cancel and polls to a terminal cancelled state", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      lobby.service.__setJobScript({ delayMs: 60000 });
      const job = await lobby.service.lobbyImportRun({ preparationId: "prep-test" });
      const digest = urlDigest(lobby.url);

      const missingYes = await run(server, [
        "lobby-import-job",
        "--job-id",
        job.jobId,
        "--expected-url-digest",
        digest,
        "--action",
        "cancel",
      ]);
      expect(missingYes.json.error.code).toBe("INPUT_INVALID");

      const cancelled = await run(server, [
        "lobby-import-job",
        "--job-id",
        job.jobId,
        "--expected-url-digest",
        digest,
        "--action",
        "cancel",
        "--yes",
      ]);
      expect(cancelled.code).toBe(0);
      expect(cancelled.json.data).toMatchObject({
        jobId: job.jobId,
        status: "cancelling",
        phase: "cancelling",
        terminal: false,
      });

      const waited = await run(server, [
        "lobby-import-job",
        "--job-id",
        job.jobId,
        "--expected-url-digest",
        digest,
        "--action",
        "status",
        "--wait",
        "5",
      ]);
      expect(waited.code).toBe(0);
      expect(waited.json.data.status).toBe("cancelled");
      expect(waited.json.data.terminal).toBe(true);
    });
  });

  it("reports JOB_INDETERMINATE when cancel is dropped after dispatch", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      lobby.service.__setJobScript({ delayMs: 60000 });
      const job = await lobby.service.lobbyImportRun({ preparationId: "prep-test" });
      server.dropAfterNextDispatch("lobby");
      const result = await run(server, [
        "lobby-import-job",
        "--job-id",
        job.jobId,
        "--expected-url-digest",
        urlDigest(lobby.url),
        "--action",
        "cancel",
        "--yes",
      ]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("JOB_INDETERMINATE");
      expect(result.json.error.retry).toBe(false);
    });
  });
});

describe("lobby-campaign-packs", () => {
  it("reads packs and rejects stale revisions without writing", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const got = await run(server, [
        "lobby-campaign-packs-get",
        "--campaign-id",
        "camp-1",
      ]);
      expect(got.code).toBe(0);
      expect(got.json.data.revision).toBe("camp-rev-1");
      expect(got.json.data.selectedCount).toBe(1);

      const stale = await run(server, [
        "lobby-campaign-packs-update",
        "--campaign-id",
        "camp-1",
        "--expected-revision",
        "camp-rev-99",
        "--yes",
        "--add",
        "fake.pack.bestiary",
      ]);
      expect(stale.json.error.code).toBe("REVISION_MISMATCH");
      expect(lobby.service.__getCalls("lobbyCampaignPacksUpdate")).toHaveLength(0);
    });
  });

  it("previews a planned diff and applies an add with a revision bump", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const preview = await run(server, [
        "lobby-campaign-packs-update",
        "--campaign-id",
        "camp-1",
        "--expected-revision",
        "camp-rev-1",
        "--dry-run",
        "--add",
        "fake.pack.bestiary",
      ]);
      expect(preview.code).toBe(0);
      expect(preview.json.data).toMatchObject({ write: false, updated: false });
      expect(preview.json.data.diff.add).toEqual(["fake.pack.bestiary"]);
      expect(lobby.service.__getCalls("lobbyCampaignPacksUpdate")).toHaveLength(0);

      const applied = await run(server, [
        "lobby-campaign-packs-update",
        "--campaign-id",
        "camp-1",
        "--expected-revision",
        "camp-rev-1",
        "--yes",
        "--add",
        "fake.pack.bestiary",
      ]);
      expect(applied.code).toBe(0);
      expect(applied.json.data.updated).toBe(true);
      expect(applied.json.data.before.revision).not.toBe(applied.json.data.after.revision);
      expect(applied.json.data.after.revision).toBe("camp-rev-2");
      expect(lobby.service.__getCalls("lobbyCampaignPacksUpdate")).toHaveLength(1);
    });
  });
});

describe("lobby-packs-read", () => {
  it("lists packs and previews entries without img", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const list = await run(server, ["lobby-packs-read"]);
      expect(list.code).toBe(0);
      expect(list.json.data.modules).toHaveLength(1);
      expect(list.json.data.modules[0].packs).toHaveLength(3);

      const page = await run(server, [
        "lobby-packs-read",
        "--pack-id",
        "fake.pack.spells",
        "--limit",
        "50",
      ]);
      expect(page.code).toBe(0);
      expect(page.json.data.entries).toHaveLength(6);
      expect(page.json.data.entries[0]).not.toHaveProperty("img");
      expect(page.json.data.entries[0]).toMatchObject({
        id: expect.any(String),
        name: expect.any(String),
        type: "Item",
      });

      const filtered = await run(server, [
        "lobby-packs-read",
        "--pack-id",
        "fake.pack.spells",
        "--query",
        "Spell 2",
      ]);
      expect(filtered.json.data.entries).toHaveLength(1);
      expect(filtered.json.data.entries[0].name).toBe("Spell 2");
    });
  });

  it("keeps a 2000-entry page under the stdout limit and writes the full page", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const compact = await run(server, [
        "lobby-packs-read",
        "--pack-id",
        "fake.pack.big",
        "--limit",
        "50",
      ]);
      expect(compact.code).toBe(0);
      expect(compact.json.data.entries).toHaveLength(50);
      expect(compact.json.data.total).toBe(2000);
      expect(compact.stdout.length).toBeLessThanOrEqual(32 * 1024);
      expect(compact.stdout).not.toContain("img");

      const directory = await tempDirectory();
      const out = join(directory, "big.json");
      const full = await run(server, [
        "lobby-packs-read",
        "--pack-id",
        "fake.pack.big",
        "--limit",
        "50",
        "--out",
        out,
      ]);
      expect(full.code).toBe(0);
      expect(full.json.data.artifact.path).toBe(out);
      const saved = JSON.parse(await readFile(out, "utf8"));
      expect(saved.entries).toHaveLength(50);
      expect(saved.entries[0].img).toMatch(/^https:/);
    });
  });

  it("rejects --limit above 50", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const result = await run(server, ["lobby-packs-read", "--limit", "51"]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("INPUT_INVALID");
    });
  });
});

describe("lobby-packs-delete", () => {
  it("previews without deleting", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const preview = await run(server, [
        "lobby-packs-delete",
        "--pack-ids",
        "fake.pack.spells",
        "--expected-revision",
        "rev-1",
        "--dry-run",
      ]);
      expect(preview.code).toBe(0);
      expect(preview.json.data.totals.packs).toBe(1);
      expect(preview.json.data.affectedCampaigns.map((entry: any) => entry.id)).toEqual([
        "camp-1",
      ]);
      expect(lobby.service.__getCalls("lobbyPacksDelete")).toHaveLength(0);
    });
  });

  it("rejects a stale revision and deletes with a revision bump", async () => {
    await withFakeCdp([], async server => {
      const lobby = addLobby(server);
      const stale = await run(server, [
        "lobby-packs-delete",
        "--pack-ids",
        "fake.pack.spells",
        "--expected-revision",
        "rev-99",
        "--yes",
      ]);
      expect(stale.json.error.code).toBe("REVISION_MISMATCH");
      expect(lobby.service.__getCalls("lobbyPacksDelete")).toHaveLength(0);

      const deleted = await run(server, [
        "lobby-packs-delete",
        "--pack-ids",
        "fake.pack.spells",
        "--expected-revision",
        "rev-1",
        "--yes",
      ]);
      expect(deleted.code).toBe(0);
      expect(deleted.json.data.deleted).toBe(true);
      expect(deleted.json.data.before.revision).toBe("rev-1");
      expect(deleted.json.data.after.revision).not.toBe(deleted.json.data.before.revision);
      expect(lobby.service.__getCalls("lobbyPacksDelete")).toHaveLength(1);
    });
  });
});

interface ReturnFixture {
  play: { url: string; page: FakePage };
  lobbyUrl: string;
}

function returnFixture(
  server: FakeCdpServer,
  navigateTo: string | null
): ReturnFixture {
  const play = addPlay(server);
  const lobbyUrl = `${server.origin}/user-files/compat/lobby.html`;
  play.page.globals.__MT_AUTH__ = { access_token: "x" };
  play.page.globals.__MT_LOBBY_SERVICE__ = {
    version: 6,
    protocolVersion: 6,
    dispatch: () => undefined,
  };
  play.page.globals.__MT_PLAY_EXIT__ = {
    version: 1,
    async navigateToLobby() {
      if (navigateTo) server.navigate("play", navigateTo);
      return {
        status: "completed",
        from: { path: "/user-files/compat/play.html", campaignId: "c1" },
        to: { path: "/user-files/compat/lobby.html" },
        returnPlayUrl: play.url,
      };
    },
  };
  return { play, lobbyUrl };
}

describe("lobby-return", () => {
  it("navigates a play page back to the lobby", async () => {
    await withFakeCdp([], async server => {
      const { play, lobbyUrl } = returnFixture(
        server,
        `${server.origin}/user-files/compat/lobby.html`
      );
      const result = await run(server, ["lobby-return", "--yes", "--timeout", "5"]);
      expect(result.code).toBe(0);
      expect(result.json.data).toEqual({
        status: "completed",
        from: { path: "/user-files/compat/play.html", campaignId: "c1" },
        to: { path: "/user-files/compat/lobby.html" },
        returnPlayUrl: play.url,
      });
      expect(server.targets[0]!.url).toBe(lobbyUrl);
    });
  });

  it("succeeds when the navigateToLobby response is lost after dispatch", async () => {
    await withFakeCdp([], async server => {
      const { play } = returnFixture(
        server,
        `${server.origin}/user-files/compat/lobby.html`
      );
      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      let paused = false;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (!paused && action === "worldInfo") {
          paused = true;
          play.page.globals.__MT_PAUSED__ = true;
          while (!play.page.globals.__MT_RELEASE__) await sleep(5);
        }
        return original(action, args, options);
      };

      const pending = run(server, ["lobby-return", "--yes", "--timeout", "5"]);
      await waitFor(() => play.page.globals.__MT_PAUSED__ === true);
      server.dropAfterNextDispatch("play");
      play.page.globals.__MT_RELEASE__ = true;
      const result = await pending;
      expect(result.code).toBe(0);
      expect(result.json.data.status).toBe("completed");
    });
  });

  it("returns alreadyInLobby from a lobby page", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const result = await run(server, ["lobby-return", "--yes"]);
      expect(result.code).toBe(0);
      expect(result.json.data).toEqual({ status: "completed", alreadyInLobby: true });
    });
  });

  it("rejects a play page without a campaign", async () => {
    await withFakeCdp([], async server => {
      addPlay(server, { campaign: null });
      const result = await run(server, ["lobby-return", "--yes"]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("reports LOGIN_REQUIRED when the destination is auth", async () => {
    await withFakeCdp([], async server => {
      returnFixture(server, `${server.origin}/auth/login`);
      const result = await run(server, ["lobby-return", "--yes", "--timeout", "3"]);
      expect(result.json.error.code).toBe("LOGIN_REQUIRED");
    });
  });

  it("reports TARGET_CHANGED when the destination is untrusted", async () => {
    await withFakeCdp([], async server => {
      returnFixture(server, "https://evil.example/user-files/compat/lobby.html");
      const result = await run(server, ["lobby-return", "--yes", "--timeout", "3"]);
      expect(result.json.error.code).toBe("TARGET_CHANGED");
    });
  });

  it("reports JOB_INDETERMINATE when the lobby is never confirmed", async () => {
    await withFakeCdp([], async server => {
      returnFixture(server, null);
      const result = await run(server, ["lobby-return", "--yes", "--timeout", "1"]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("JOB_INDETERMINATE");
    });
  });
});