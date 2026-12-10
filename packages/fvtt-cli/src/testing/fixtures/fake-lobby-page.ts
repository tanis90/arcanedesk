import { createFakePage, type FakeFile, type FakePage } from "../fake-page.js";

export interface FakeLobbyPageOptions {
  url?: string;
  auth?: boolean;
  service?: "stub" | "none";
}

export interface FakeJobScript {
  phases?: string[];
  failures?: number;
  terminal?: "succeeded" | "failed" | "cancelled";
  cancelBehaviour?: "cancel" | "hold";
  delayMs?: number;
}

interface FakeJob {
  id: string;
  preparationId: string;
  kind: string;
  totalEntries: number;
  startedAt: number;
  endedAt: number | null;
  phase: string;
  terminal: boolean;
  failures: Array<Record<string, unknown>>;
  failureCount: number;
  warnings: unknown[];
  error: unknown;
  report: unknown;
  progress: Record<string, unknown>;
  plan: unknown;
  phaseIndex: number;
  cancelRequested: boolean;
  cancelAt: number | null;
  script: FakeJobScript;
}

const DEFAULT_LOBBY_URL = "https://arcanemap.com/user-files/compat/lobby.html";
const TERMINAL_STATES = new Set(["succeeded", "completed", "failed", "cancelled", "canceled", "aborted", "rejected", "error"]);
const RULESETS = [
  { id: "2014", label: "D&D 5e (2014)", system: "dnd5e" },
  { id: "2024", label: "D&D 5e (2024)", system: "dnd5e" },
  { id: "coc7", label: "Call of Cthulhu 7e", system: "coc7" },
];

function codedError(code: string, message: string, details: Record<string, unknown> = {}): Error {
  const error = new Error(`${code}: ${message}`) as Error & {
    code: string;
    details: Record<string, unknown>;
  };
  error.code = code;
  error.details = details;
  return error;
}

function pageSlice<T>(
  items: T[],
  cursor: unknown,
  limit: unknown,
  defaultLimit = 50,
  maxLimit = 50
): { items: T[]; total: number; limit: number; nextCursor: string | null } {
  const parsedOffset = Number.parseInt(String(cursor ?? "0"), 10);
  const offset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
  const parsedLimit = Number.parseInt(String(limit ?? defaultLimit), 10);
  const capped = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(1, parsedLimit), maxLimit)
    : defaultLimit;
  const page = items.slice(offset, offset + capped);
  return {
    items: page,
    total: items.length,
    limit: capped,
    nextCursor: offset + page.length < items.length ? String(offset + page.length) : null,
  };
}

interface PackMeta {
  packId: string;
  moduleId: string;
  name: string;
  label: string;
  type: string;
  version: string;
  entryCount: number;
  importedAt: string;
  bookId: string | null;
}

function entryCountFromName(name: string): number {
  const match = /(\d{3,})/.exec(name);
  return match ? Number.parseInt(match[1]!, 10) : 3;
}

export function fakeLobbyPage(options: FakeLobbyPageOptions = {}): FakePage {
  const url = options.url ?? DEFAULT_LOBBY_URL;
  const globals: Record<string, any> = {};
  if (options.auth !== false) {
    globals.__MT_AUTH__ = { access_token: "x" };
  }

  const page = createFakePage({ kind: "lobby", url, globals });
  if ((options.service ?? "stub") === "none") return page;

  const calls: Array<{ action: string; args: unknown }> = [];
  const record = (action: string, args: unknown): void => {
    calls.push({ action, args });
  };

  const campaigns = [
    { id: "camp-1", name: "Campaign One", ruleset: "2024", owner: "user-gm", playUrl: "play.html?campaign=camp-1" },
    { id: "camp-2", name: "Campaign Two", ruleset: "2014", owner: "user-gm", playUrl: "play.html?campaign=camp-2" },
    { id: "camp-3", name: "Campaign Three", ruleset: "coc7", owner: "user-gm", playUrl: "play.html?campaign=camp-3" },
  ];

  const packs: PackMeta[] = [
    {
      packId: "fake.pack.spells",
      moduleId: "fake.module",
      name: "Spells",
      label: "Fake Spells",
      type: "Item",
      version: "1.0.0",
      entryCount: 6,
      importedAt: "2026-01-01T00:00:00.000Z",
      bookId: null,
    },
    {
      packId: "fake.pack.bestiary",
      moduleId: "fake.module",
      name: "Bestiary",
      label: "Fake Bestiary",
      type: "Actor",
      version: "1.0.0",
      entryCount: 4,
      importedAt: "2026-01-01T00:00:00.000Z",
      bookId: null,
    },
    {
      packId: "fake.pack.big",
      moduleId: "fake.module",
      name: "Big Pack",
      label: "2000 entries",
      type: "Item",
      version: "2.0.0",
      entryCount: 2000,
      importedAt: "2026-01-01T00:00:00.000Z",
      bookId: null,
    },
  ];

  let libraryRevision = "rev-1";
  let libraryVersion = 1;

  const entriesById = new Map<string, Array<Record<string, unknown>>>();
  const entriesFor = (pack: PackMeta): Array<Record<string, unknown>> => {
    const cached = entriesById.get(pack.packId);
    if (cached) return cached;
    const entries: Array<Record<string, unknown>> = [];
    for (let index = 1; index <= pack.entryCount; index += 1) {
      const name =
        pack.packId === "fake.pack.big"
          ? `Big Entry ${index}`
          : pack.packId === "fake.pack.bestiary"
            ? `Creature ${index}`
            : `Spell ${index}`;
      entries.push({
        id: `${pack.packId}.${index}`,
        name,
        type: pack.type,
        img: `https://cdn.example.invalid/assets/${pack.packId}/${index}.png?signature=${"a".repeat(120)}`,
        ...(index % 3 === 1 ? { level: index } : {}),
      });
    }
    entriesById.set(pack.packId, entries);
    return entries;
  };

  interface CampaignState {
    refs: Array<Record<string, unknown>>;
    enabledSources: Record<string, boolean> | null;
    packsRev: string | null;
    revision: number;
  }
  const campaignStates = new Map<string, CampaignState>([
    [
      "camp-1",
      {
        refs: [{ packId: "fake.pack.spells", ownerPid: "user-gm", addedAt: null, missing: false }],
        enabledSources: { srd2014: false, srd2024: true },
        packsRev: "packs-rev-1",
        revision: 1,
      },
    ],
    [
      "camp-2",
      {
        refs: [{ packId: "fake.pack.bestiary", ownerPid: "user-gm", addedAt: null, missing: false }],
        enabledSources: { srd2014: true, srd2024: false },
        packsRev: "packs-rev-1",
        revision: 1,
      },
    ],
    [
      "camp-3",
      {
        refs: [],
        enabledSources: null,
        packsRev: null,
        revision: 1,
      },
    ],
  ]);

  const jobs = new Map<string, FakeJob>();
  let jobSequence = 0;
  let preparationSequence = 0;
  let jobScript: FakeJobScript = {};
  const expectedFiles = new Map<string, { size?: number; sha256?: string }>();

  let fileInput: any = null;
  const getFileInput = (): any => {
    if (!fileInput) {
      fileInput = page.globals.document.createElement("input");
      fileInput.type = "file";
      fileInput.hidden = true;
    }
    return fileInput;
  };

  const currentFile = (): FakeFile => {
    const input = getFileInput();
    const file = input.files?.[0] ?? null;
    if (!file) {
      throw codedError("FILE_REQUIRED", "No file is bound to the lobby file input");
    }
    return file;
  };

  const campaignPacks = (campaignId: string): CampaignState => {
    const state = campaignStates.get(campaignId);
    if (!state) throw codedError("CAMPAIGN_NOT_FOUND", `Campaign ${campaignId} does not exist`);
    return state;
  };

  const campaignStateView = (campaignId: string): Record<string, any> => {
    const campaign = campaigns.find(entry => entry.id === campaignId);
    if (!campaign) throw codedError("CAMPAIGN_NOT_FOUND", `Campaign ${campaignId} does not exist`);
    const state = campaignPacks(campaignId);
    return {
      campaign: {
        id: campaign.id,
        name: campaign.name,
        ruleset: campaign.ruleset,
        owner: campaign.owner,
        playUrl: campaign.playUrl,
      },
      ruleset: campaign.ruleset,
      revision: `camp-rev-${state.revision}`,
      packsRev: state.packsRev,
      enabledSources: state.enabledSources,
      selectedCount: state.refs.filter(ref => ref.missing !== true).length,
      missingCount: state.refs.filter(ref => ref.missing === true).length,
    };
  };

  const finishJob = (job: FakeJob, phase: string): void => {
    job.terminal = true;
    job.phase = phase;
    job.endedAt = Date.now();
    if (phase === "failed") {
      const count = job.script.failures ?? 0;
      job.failureCount = count;
      job.failures = Array.from({ length: count }, (_, index) => ({
        entryId: `entry-${index + 1}`,
        name: `Entry ${index + 1}`,
        message: "scripted failure",
      }));
      job.error = { code: "IMPORT_FAILED", message: `${count} entries failed` };
      job.report = {
        kind: job.kind,
        succeeded: Math.max(0, job.totalEntries - count),
        failed: count,
        failures: job.failures,
        warnings: [],
      };
    } else if (phase === "cancelled") {
      job.failureCount = 0;
      job.failures = [];
      job.report = { kind: job.kind, cancelled: true, failures: [], warnings: [] };
    } else {
      job.failureCount = 0;
      job.failures = [];
      job.report = {
        kind: job.kind,
        succeeded: job.totalEntries,
        failed: 0,
        failures: [],
        warnings: [],
      };
    }
    job.progress = {
      ...job.progress,
      done: phase === "succeeded" ? job.totalEntries : job.progress.done,
      currentName: null,
    };
  };

  const refreshJob = (job: FakeJob): void => {
    if (job.terminal) return;
    const now = Date.now();
    if (job.cancelRequested) {
      if (job.script.cancelBehaviour === "hold") {
        job.phase = "cancelling";
        return;
      }
      if (job.cancelAt !== null && now - job.cancelAt >= 300) {
        finishJob(job, "cancelled");
      } else {
        job.phase = "cancelling";
      }
      return;
    }
    const phases = job.script.phases;
    if (Array.isArray(phases) && phases.length > 0) {
      const phase = phases[Math.min(job.phaseIndex, phases.length - 1)]!;
      job.phaseIndex += 1;
      if (TERMINAL_STATES.has(phase.toLowerCase())) {
        finishJob(job, phase);
      } else if (job.phaseIndex >= phases.length && job.script.terminal) {
        finishJob(job, job.script.terminal);
      } else {
        job.phase = phase;
      }
      return;
    }
    const delay = job.script.delayMs ?? 300;
    if (now - job.startedAt >= delay) {
      finishJob(job, job.script.terminal ?? "succeeded");
    } else {
      job.phase = "running";
    }
  };

  const jobSnapshot = (job: FakeJob): Record<string, unknown> => ({
    jobId: job.id,
    preparationId: job.preparationId,
    kind: job.kind,
    phase: job.phase,
    status: job.phase,
    terminal: TERMINAL_STATES.has(job.phase.toLowerCase()),
    plan: job.plan,
    progress: job.progress,
    currentItem:
      job.progress && typeof job.progress === "object"
        ? (job.progress as Record<string, unknown>).currentName ?? null
        : null,
    failureCount: job.failureCount,
    failures: job.failures.slice(0, 50),
    warnings: job.warnings.slice(0, 50),
    error: job.error,
    cleanup: null,
    report: job.report,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    elapsedMs: (job.endedAt ?? Date.now()) - job.startedAt,
  });

  const service: Record<string, any> = {
    __owner: "lobby-service",
    version: 6,
    apiVersion: 6,
    protocolVersion: 6,
    actions: [
      "lobbyImportInspect",
      "lobbyImportRun",
      "lobbyImportStatus",
      "lobbyImportCancel",
      "lobbyCampaignsList",
      "lobbyPacksList",
      "lobbyPackRead",
      "lobbyPacksDeletePreview",
      "lobbyPacksDelete",
      "lobbyCampaignPacksGet",
      "lobbyCampaignPacksUpdate",
      "lobbyRulesetsList",
      "getFileInput",
    ],
    __calls: calls,
    __jobs: jobs,
    __getCalls(action: string): Array<{ action: string; args: unknown }> {
      return calls.filter(call => call.action === action);
    },
    __resetCalls(): void {
      calls.length = 0;
    },
    __setJobScript(script: FakeJobScript = {}): void {
      jobScript = { ...script };
    },
    __expectFile(name: string, expectation: { size?: number; sha256?: string }): void {
      expectedFiles.set(name, { ...expectation });
    },
    getFileInput,
    dispatch(action: string, args: unknown): unknown {
      const method = service[action];
      if (typeof method !== "function") {
        throw codedError("ACTION_UNKNOWN", `Unknown lobby action: ${action}`);
      }
      return method(args ?? {});
    },
    lobbyRulesetsList(args: unknown = {}): unknown {
      record("lobbyRulesetsList", args);
      return { rulesets: RULESETS.map(entry => ({ ...entry })) };
    },
    async lobbyCampaignsList(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyCampaignsList", args);
      const page = pageSlice(campaigns, args.cursor, args.limit, 50, 100);
      return {
        campaigns: page.items,
        total: page.total,
        limit: page.limit,
        nextCursor: page.nextCursor,
      };
    },
    async lobbyPacksList(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyPacksList", args);
      const wanted =
        args.moduleId === undefined || args.moduleId === null || args.moduleId === ""
          ? null
          : String(args.moduleId);
      const filtered = wanted ? packs.filter(pack => pack.moduleId === wanted) : packs;
      const page = pageSlice(filtered, args.cursor, args.limit, 50, 100);
      const groups = new Map<string, { moduleId: string; title: string; packs: unknown[] }>();
      for (const pack of page.items) {
        if (!groups.has(pack.moduleId)) {
          groups.set(pack.moduleId, {
            moduleId: pack.moduleId,
            title: pack.moduleId === "fake.module" ? "Fake Module" : pack.moduleId,
            packs: [],
          });
        }
        groups.get(pack.moduleId)!.packs.push({ ...pack });
      }
      return {
        revision: libraryRevision,
        modules: [...groups.values()],
        packCount: packs.length,
        total: page.total,
        limit: page.limit,
        nextCursor: page.nextCursor,
      };
    },
    async lobbyPackRead(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyPackRead", args);
      const pack = packs.find(entry => entry.packId === args.packId);
      if (!pack) throw codedError("PACK_NOT_FOUND", `No pack ${args.packId}`);
      const query = String(args.query ?? "").trim().toLowerCase();
      const filtered = entriesFor(pack).filter(entry =>
        !query
          ? true
          : `${String(entry.id)} ${String(entry.name)} ${String(entry.type)}`
              .toLowerCase()
              .includes(query)
      );
      const page = pageSlice(filtered, args.cursor, args.limit, 50, 50);
      return {
        pack: { ...pack },
        revision: libraryRevision,
        entries: page.items,
        nextCursor: page.nextCursor,
        total: page.total,
        query: query || null,
        limit: page.limit,
      };
    },
    async lobbyCampaignPacksGet(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyCampaignPacksGet", args);
      const view = campaignStateView(String(args.campaignId ?? ""));
      const state = campaignPacks(String(args.campaignId ?? ""));
      const page = pageSlice(state.refs, args.cursor, args.limit, 50, 50);
      return {
        ...view,
        refs: page.items,
        refTotal: page.total,
        refLimit: page.limit,
        nextRefCursor: page.nextCursor,
        builtins: args.includeBuiltins === false ? [] : [{ id: "srd", name: "SRD" }],
        books: null,
        srdApplicable: view.ruleset === "2014" || view.ruleset === "2024",
        hint: "expectedRevision is a client read-model fingerprint",
      };
    },
    async lobbyCampaignPacksUpdate(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyCampaignPacksUpdate", args);
      const campaignId = String(args.campaignId ?? "");
      const state = campaignPacks(campaignId);
      const before = campaignStateView(campaignId);
      if (String(before.revision) !== String(args.expectedRevision)) {
        throw codedError("REVISION_MISMATCH", "campaign packs revision changed", {
          expected: args.expectedRevision,
          actual: before.revision,
        });
      }
      const add = Array.isArray(args.add)
        ? args.add.map((id: unknown) => String(id)).filter(Boolean)
        : [];
      const remove = new Set(
        Array.isArray(args.remove)
          ? args.remove.map((id: unknown) => String(id))
          : []
      );
      const beforeIds = new Set(state.refs.map(ref => String(ref.packId)));
      let changed = false;
      for (const id of remove) {
        if (beforeIds.has(id)) changed = true;
      }
      state.refs = state.refs.filter(ref => !remove.has(String(ref.packId)));
      for (const id of add) {
        const existing = state.refs.find(ref => String(ref.packId) === id);
        if (existing) {
          if (existing.missing === true) {
            existing.missing = false;
            changed = true;
          }
          continue;
        }
        state.refs.push({ packId: id, ownerPid: "user-gm", addedAt: null, missing: false });
        changed = true;
      }
      if (args.enabledSourcesPatch && typeof args.enabledSourcesPatch === "object") {
        state.enabledSources = {
          ...(state.enabledSources ?? {}),
          ...args.enabledSourcesPatch,
        };
        changed = true;
      }
      if (changed) {
        state.revision += 1;
        state.packsRev = `packs-rev-${state.revision}`;
      }
      const after = campaignStateView(campaignId);
      return {
        campaignId,
        expectedRevision: args.expectedRevision,
        changed: { packs: changed, sources: Boolean(args.enabledSourcesPatch) },
        before: {
          revision: before.revision,
          selectedCount: before.selectedCount,
          missingCount: before.missingCount,
          enabledSources: before.enabledSources,
          packsRev: before.packsRev,
        },
        after: {
          campaign: after.campaign,
          ruleset: after.ruleset,
          revision: after.revision,
          packsRev: after.packsRev,
          enabledSources: after.enabledSources,
          selectedCount: after.selectedCount,
          missingCount: after.missingCount,
        },
        revision: after.revision,
        packsRev: after.packsRev,
        readback: {
          selectedCount: after.selectedCount,
          missingCount: after.missingCount,
          enabledSources: after.enabledSources,
          packsRev: after.packsRev,
        },
        applied: {
          added: add.filter(id => !beforeIds.has(id)),
          removed: [...remove].filter(id => beforeIds.has(id)),
        },
        note: "Incremental add/remove only",
      };
    },
    async lobbyPacksDeletePreview(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyPacksDeletePreview", args);
      if (
        args.expectedRevision !== undefined
        && args.expectedRevision !== null
        && String(args.expectedRevision) !== libraryRevision
      ) {
        throw codedError("REVISION_MISMATCH", "library revision changed", {
          expected: args.expectedRevision,
          actual: libraryRevision,
        });
      }
      const ids = Array.isArray(args.packIds)
        ? args.packIds.map((id: unknown) => String(id))
        : [];
      const rows = ids.map(packId => {
        const meta = packs.find(pack => pack.packId === packId) ?? null;
        return {
          packId,
          exists: meta !== null,
          label: meta ? meta.label : packId,
          moduleId: meta ? meta.moduleId : "",
          entryCount: meta ? meta.entryCount : 0,
          outwardEntryCount: meta ? meta.entryCount : null,
          batchCount: meta ? 1 : 0,
          legacyRowCount: 0,
        };
      });
      const missing = rows.filter(row => !row.exists).map(row => row.packId);
      const wanted = new Set(ids);
      const affected = campaigns.filter(campaign => {
        const state = campaignStates.get(campaign.id);
        return (state?.refs ?? []).some(ref => wanted.has(String(ref.packId)));
      });
      const campaignPage = pageSlice(affected, args.campaignCursor, args.campaignLimit, 50, 50);
      const totals = {
        packs: rows.filter(row => row.exists).length,
        entries: rows.reduce((sum, row) => sum + row.entryCount, 0),
        batches: rows.reduce((sum, row) => sum + row.batchCount, 0),
        campaigns: campaignPage.total,
        assets: 0,
      };
      return {
        revision: libraryRevision,
        packs: rows,
        missing,
        affectedCampaigns: campaignPage.items,
        affectedCampaignCount: campaignPage.total,
        campaignCursor: args.campaignCursor ?? null,
        campaignLimit: campaignPage.limit,
        nextCampaignCursor: campaignPage.nextCursor,
        assetCount: 0,
        assets: { count: 0, batchCount: 0 },
        totals,
        worldSnapshots: "preserved",
      };
    },
    async lobbyPacksDelete(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyPacksDelete", args);
      if (String(args.expectedRevision) !== libraryRevision) {
        throw codedError("REVISION_MISMATCH", "library revision changed", {
          expected: args.expectedRevision,
          actual: libraryRevision,
        });
      }
      const ids = Array.isArray(args.packIds)
        ? args.packIds.map((id: unknown) => String(id))
        : [];
      const unknown = ids.filter(id => !packs.some(pack => pack.packId === id));
      if (unknown.length > 0) {
        throw codedError("PACK_NOT_FOUND", `No packs ${unknown.join(", ")}`, { missing: unknown });
      }
      for (let index = packs.length - 1; index >= 0; index -= 1) {
        if (ids.includes(packs[index]!.packId)) packs.splice(index, 1);
      }
      libraryVersion += 1;
      libraryRevision = `rev-${libraryVersion}`;
      return {
        revision: libraryRevision,
        packIds: ids,
        purged: { meta: ids.length, entries: 0, batches: ids.length },
        remaining: { packs: packs.length, modules: 1 },
        worldSnapshots: "preserved",
        note: "World snapshots are preserved",
      };
    },
    async lobbyImportInspect(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyImportInspect", args);
      const file = currentFile();
      if (args.filename !== undefined && String(args.filename) !== String(file.name)) {
        throw codedError("FILE_IDENTITY_MISMATCH", `filename mismatch: ${file.name}`, {
          actual: file.name,
        });
      }
      if (args.size !== undefined && Number(args.size) !== Number(file.size)) {
        throw codedError("FILE_IDENTITY_MISMATCH", `size mismatch: ${file.size}`, {
          actual: file.size,
        });
      }
      const expectedSha = expectedFiles.get(file.name)?.sha256;
      if (
        expectedSha
        && String(args.sha256 ?? "").toLowerCase() !== String(expectedSha).toLowerCase()
      ) {
        throw codedError("FILE_IDENTITY_MISMATCH", `sha256 mismatch: ${expectedSha}`, {
          actual: expectedSha,
        });
      }
      const options =
        args.options && typeof args.options === "object" ? args.options : {};
      const kind = args.expectedKind === "module" ? "module" : "world";
      const entryCount = entryCountFromName(file.name);
      const plan: Record<string, unknown> = {
        schemaVersion: 1,
        kind,
        file: {
          name: file.name,
          size: file.size,
          lastModified: file.lastModified ?? null,
          sha256: args.sha256 ?? null,
        },
        options: {
          campaignName: options.campaignName ?? "",
          ruleset: options.ruleset ?? null,
          failurePolicy: options.failurePolicy ?? "abort",
          migrate: false,
        },
        failurePolicy: options.failurePolicy ?? "abort",
        warnings: [],
        replace: null,
        totals:
          kind === "module"
            ? { packs: 1, entries: entryCount, assetBytes: 0 }
            : { mapped: entryCount, embedded: 0, assets: 0, entries: entryCount },
      };
      if (kind === "module") {
        Object.assign(plan, {
          moduleId: "fake.module",
          title: "Fake Module",
          version: "1.0.0",
          prepared: false,
          target: { mode: "user-library", scope: "profile/me" },
        });
      } else {
        Object.assign(plan, {
          title: "Fake World",
          system: "dnd5e",
          systemVersion: "5.0.0",
          coreVersion: "12.0",
          target: { mode: "new", campaignId: null, name: options.campaignName ?? "" },
          rules: {
            selected: options.ruleset ?? null,
            suggested: "2024",
            inherited: null,
            locked: false,
            hint: null,
            sourceSystem: "dnd5e",
            compatibleRulesets: ["2014", "2024"],
          },
        });
      }
      preparationSequence += 1;
      return {
        preparationId: `prep-${preparationSequence}`,
        kind,
        plan,
      };
    },
    async lobbyImportRun(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyImportRun", args);
      if (typeof args.preparationId !== "string" || !args.preparationId) {
        throw codedError("INPUT_INVALID", "preparationId is required");
      }
      jobSequence += 1;
      const totalEntries = jobScript.failures ?? 9;
      const job: FakeJob = {
        id: `job-${jobSequence}`,
        preparationId: args.preparationId,
        kind: "world",
        totalEntries,
        startedAt: Date.now(),
        endedAt: null,
        phase: "running",
        terminal: false,
        failures: [],
        failureCount: 0,
        warnings: [],
        error: null,
        report: null,
        progress: { done: 0, total: totalEntries, currentName: "Preparing" },
        plan: null,
        phaseIndex: 0,
        cancelRequested: false,
        cancelAt: null,
        script: { ...jobScript },
      };
      jobs.set(job.id, job);
      return { jobId: job.id, plan: null };
    },
    async lobbyImportStatus(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyImportStatus", args);
      const job = jobs.get(String(args.jobId ?? ""));
      if (!job) throw codedError("JOB_NOT_FOUND", `Unknown import job: ${args.jobId}`);
      refreshJob(job);
      return jobSnapshot(job);
    },
    async lobbyImportCancel(args: Record<string, any> = {}): Promise<unknown> {
      record("lobbyImportCancel", args);
      const job = jobs.get(String(args.jobId ?? ""));
      if (!job) throw codedError("JOB_NOT_FOUND", `Unknown import job: ${args.jobId}`);
      if (job.terminal) {
        return { jobId: job.id, phase: job.phase, status: job.phase, terminal: true };
      }
      job.cancelRequested = true;
      job.cancelAt = Date.now();
      job.phase = "cancelling";
      return { jobId: job.id, phase: "cancelling", status: "cancelling", terminal: false };
    },
  };

  page.globals.__MT_LOBBY_SERVICE__ = service;
  return page;
}