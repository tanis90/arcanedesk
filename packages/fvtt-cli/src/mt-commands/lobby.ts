import type { Command } from "commander";
import { CliError } from "../errors.js";
import { parseProfileFlag, urlDigest, type PageKind } from "../page-profile.js";
import { selectPageTarget } from "../page-target.js";
import {
  emitMt,
  options,
  readJsonObjectOpts,
  requireYes,
  resolveJsonArg,
  runtimeTimeout,
  writeOut,
} from "../mt-play/shared.js";
import type { MtHandler, MtHandlerContext } from "../mt-play/types.js";
import type { MtCommandContext } from "./index.js";
import { LobbyClient, withLobbyClient } from "../mt-lobby/client.js";
import {
  diffCampaignRefs,
  normalizeEnabledSourcesPatch,
  readCampaignPacksAll,
} from "../mt-lobby/campaigns.js";
import { prepareLobbySourceFile } from "../mt-lobby/file-fence.js";
import {
  bindLobbyFileInput,
  buildInspectPayload,
  readSupportedRulesets,
  validateImportInput,
} from "../mt-lobby/import.js";
import {
  assertJobDeterminate,
  isIndeterminateJob,
  isTerminalJob,
  jobPhaseOf,
  projectJobStatus,
  waitForJobStatus,
} from "../mt-lobby/job.js";
import { returnToLobby } from "../mt-lobby/navigate-return.js";
import {
  parseCampaignLimit,
  parseCampaignRefLimit,
  parseCsvList,
  parsePackLimit,
  requireStringOption,
} from "../mt-lobby/packs.js";
import {
  normalizePlanHash,
  planSha256,
  planSummary,
  projectPackList,
  projectPackPage,
  projectRulesets,
} from "../mt-lobby/project.js";

interface LobbyGlobalOptions {
  host?: string;
  port?: string;
  targetId?: string;
  targetUrl?: string;
  profile?: "auto" | "foundry" | "mtcompat";
}

const FAILED_JOB_STATES = new Set([
  "failed",
  "cancelled",
  "canceled",
  "aborted",
  "rejected",
  "error",
]);

function endpointOf(command: Command): { host: string; port: number } {
  const globals = command.optsWithGlobals<LobbyGlobalOptions>();
  const port = Number.parseInt(String(globals.port ?? "9222"), 10);
  return {
    host: globals.host ?? "127.0.0.1",
    port: Number.isFinite(port) ? port : 9222,
  };
}

function profileOf(command: Command): "auto" | "foundry" | "mtcompat" {
  const globals = command.optsWithGlobals<LobbyGlobalOptions>();
  return parseProfileFlag(globals.profile ?? process.env.ARCANE_FVTT_PROFILE);
}

function emitLobby(
  data: unknown,
  ctx: MtHandlerContext,
  action: string
): void {
  emitMt(data, { ...ctx, page: "lobby" }, action);
}

async function attachArtifact(
  data: Record<string, unknown>,
  opts: Record<string, any>,
  value: unknown
): Promise<void> {
  const artifact = await writeOut(opts, value);
  if (artifact) data.artifact = artifact;
}

function parseWaitSeconds(value: unknown): number {
  if (value === undefined || value === null || value === "") return 0;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 600) {
    throw new CliError("INPUT_INVALID", "--wait must be an integer between 1 and 600", {
      value,
    });
  }
  return parsed;
}

function requireDryRunOrYes(opts: Record<string, any>, command: string): boolean {
  const dryRun = opts.dryRun === true;
  const yes = opts.yes === true;
  if (dryRun && yes) {
    throw new CliError("INPUT_INVALID", `--dry-run and --yes are mutually exclusive for ${command}`);
  }
  if (!dryRun && !yes) {
    throw new CliError("INPUT_INVALID", `${command} requires --dry-run or --yes`);
  }
  return dryRun;
}

async function runLobbyHandler(
  command: Command,
  ctx: MtCommandContext,
  handler: MtHandler,
  pageKinds: PageKind[] = ["lobby"]
): Promise<void> {
  const globals = command.optsWithGlobals<LobbyGlobalOptions>();
  const selection = await selectPageTarget({
    endpoint: endpointOf(command),
    ...(globals.targetId ? { targetId: globals.targetId } : {}),
    ...(globals.targetUrl ? { targetUrl: globals.targetUrl } : {}),
    profile: profileOf(command),
    pageKinds,
  });
  if (selection.profile !== "mtcompat") {
    throw new CliError(
      "TARGET_UNAVAILABLE",
      "No trusted mtcompat lobby page is open",
      { profile: selection.profile, page: selection.page }
    );
  }
  await handler(command, {
    profileFlag: profileOf(command),
    target: selection.target,
    page: selection.page,
  });
}

const lobbyRulesetsHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const client = new LobbyClient(ctx.target);
  await withLobbyClient(client, async () => {
    await client.preflight("lobbyRulesetsList", { timeoutMs: runtimeTimeout(opts) });
    const value = await client.call<unknown>(
      "lobbyRulesetsList",
      {},
      { timeoutMs: runtimeTimeout(opts) }
    );
    const data: Record<string, unknown> = { rulesets: projectRulesets(value) };
    await attachArtifact(data, opts, value);
    emitLobby(data, ctx, "lobbyRulesetsList");
  });
};

const lobbyCampaignsHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const args: Record<string, unknown> = {};
  const limit = parseCampaignLimit(opts.limit);
  if (limit !== undefined) args.limit = limit;
  if (typeof opts.cursor === "string" && opts.cursor) args.cursor = opts.cursor;

  const client = new LobbyClient(ctx.target);
  await withLobbyClient(client, async () => {
    await client.preflight("lobbyCampaignsList", { timeoutMs: runtimeTimeout(opts) });
    const value = await client.call<Record<string, any>>(
      "lobbyCampaignsList",
      args,
      { timeoutMs: runtimeTimeout(opts) }
    );
    const data: Record<string, unknown> = {
      campaigns: Array.isArray(value.campaigns) ? value.campaigns : [],
      total: value.total,
      limit: value.limit,
      nextCursor: value.nextCursor ?? null,
    };
    await attachArtifact(data, opts, value);
    emitLobby(data, ctx, "lobbyCampaignsList");
  });
};

const lobbyImportStartHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const dryRun = requireDryRunOrYes(opts, "lobby-import-start");
  if (!dryRun) {
    requireYes(opts);
    if (typeof opts.expectedPlanSha256 !== "string" || !opts.expectedPlanSha256.trim()) {
      throw new CliError(
        "INPUT_INVALID",
        "A formal import requires --expected-plan-sha256 from the dry run"
      );
    }
  }
  const waitSeconds = parseWaitSeconds(opts.wait);
  const timeoutMs = runtimeTimeout(opts, 60000);
  const input = validateImportInput(await readJsonObjectOpts(opts));
  const allowRoots = Array.isArray(opts.allowRoot)
    ? opts.allowRoot.filter((root: unknown): root is string => typeof root === "string")
    : [];

  const client = new LobbyClient(ctx.target);
  await withLobbyClient(client, async () => {
    await client.preflight("lobbyImportInspect", {
      timeoutMs,
      requireFileInput: true,
    });

    if (input.expectedKind !== "module") {
      const rulesets = await readSupportedRulesets(client, timeoutMs);
      if (!input.ruleset || !rulesets.some(ruleset => ruleset.id === input.ruleset)) {
        throw new CliError(
          "INPUT_INVALID",
          "The selected ruleset is not supported by the current deployment",
          {
            ruleset: input.ruleset ?? null,
            supportedRulesets: rulesets.map(ruleset => ruleset.id),
          }
        );
      }
    }

    const file = await prepareLobbySourceFile(input.sourcePath, {
      cwd: process.cwd(),
      allowRoots,
    });
    await bindLobbyFileInput(client, file.realPath, timeoutMs);
    const inspection = await client.call<Record<string, any>>(
      "lobbyImportInspect",
      buildInspectPayload(input, file),
      { timeoutMs }
    );

    const preparationId = inspection?.preparationId;
    if (typeof preparationId !== "string" || !preparationId) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The lobby service did not create an import preparation"
      );
    }
    const plan = inspection?.plan;
    if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The lobby service returned no import plan"
      );
    }
    const kind =
      typeof inspection.kind === "string" ? inspection.kind : input.expectedKind ?? null;
    const planHash = planSha256(plan);
    const summary = planSummary(plan);

    if (dryRun) {
      const data: Record<string, unknown> = {
        dryRun: true,
        kind,
        filename: file.filename,
        size: file.size,
        sha256: file.sha256,
        planSha256: planHash,
        planSummary: summary,
      };
      await attachArtifact(data, opts, plan);
      emitLobby(data, ctx, "lobbyImportStart");
      return;
    }

    const expected = normalizePlanHash(opts.expectedPlanSha256);
    if (planHash !== expected) {
      throw new CliError(
        "PLAN_CHANGED",
        "The import plan changed since the dry run; no job was started",
        { expected, actual: planHash, jobStarted: false }
      );
    }

    const run = await client.call<Record<string, any>>(
      "lobbyImportRun",
      { preparationId },
      { timeoutMs }
    );
    const jobId = run?.jobId;
    if (typeof jobId !== "string" || !jobId) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The lobby service started no import job"
      );
    }

    const data: Record<string, unknown> = {
      jobStarted: true,
      jobId,
      planSha256: planHash,
      target: { id: ctx.target.id, urlDigest: urlDigest(ctx.target.url) },
    };

    if (waitSeconds > 0) {
      const waited = await waitForJobStatus(client, jobId, {
        waitSeconds,
        timeoutMs: runtimeTimeout(opts),
      });
      const status = waited.projection.status.toLowerCase();
      if (!waited.timedOut && FAILED_JOB_STATES.has(status)) {
        const details: Record<string, unknown> = { ...waited.projection };
        try {
          const artifact = await writeOut(opts, waited.status);
          if (artifact) details.artifact = artifact;
        } catch (error) {
          if (!(error instanceof CliError)) throw error;
          details.artifactError = { code: error.code, message: error.message };
        }
        throw new CliError(
          status === "cancelled" || status === "canceled"
            ? "IMPORT_CANCELLED"
            : "IMPORT_FAILED",
          `Import job ${jobId} ended ${waited.projection.status}`,
          details
        );
      }
      data.waited = waited.projection;
      if (waited.timedOut) data.waitTimedOut = true;
      const artifact = await writeOut(opts, waited.status);
      if (artifact) data.artifact = artifact;
    } else {
      await attachArtifact(data, opts, data);
    }
    emitLobby(data, ctx, "lobbyImportStart");
  });
};

const lobbyImportJobHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const jobId = requireStringOption(opts.jobId, "--job-id");
  const expectedDigest = requireStringOption(
    opts.expectedUrlDigest,
    "--expected-url-digest"
  );
  const action = typeof opts.action === "string" && opts.action ? opts.action : "status";
  if (action !== "status" && action !== "cancel") {
    throw new CliError("INPUT_INVALID", "--action must be status or cancel");
  }
  if (action === "cancel") requireYes(opts);
  const waitSeconds = parseWaitSeconds(opts.wait);
  const timeoutMs = runtimeTimeout(opts);

  const actualDigest = urlDigest(ctx.target.url);
  if (expectedDigest !== actualDigest) {
    throw new CliError(
      "TARGET_CHANGED",
      "The expected URL digest does not match the current lobby page",
      { expected: expectedDigest, actual: actualDigest }
    );
  }

  const client = new LobbyClient(ctx.target);
  await withLobbyClient(client, async () => {
    if (action === "status") {
      await client.preflight("lobbyImportStatus", { timeoutMs });
      let status = await client.call<unknown>(
        "lobbyImportStatus",
        { jobId },
        { timeoutMs }
      );
      assertJobDeterminate(status);
      let timedOut = false;
      if (waitSeconds > 0 && !isTerminalJob(status)) {
        const waited = await waitForJobStatus(client, jobId, {
          waitSeconds,
          timeoutMs,
        });
        status = waited.status;
        timedOut = waited.timedOut;
      }
      const data: Record<string, unknown> = { ...projectJobStatus(status) };
      if (timedOut) data.waitTimedOut = true;
      await attachArtifact(data, opts, status);
      emitLobby(data, ctx, "lobbyImportJob");
      return;
    }

    await client.preflight("lobbyImportCancel", { timeoutMs });
    const result = await client.call<Record<string, any>>(
      "lobbyImportCancel",
      { jobId },
      { timeoutMs }
    );
    if (isIndeterminateJob(result)) {
      throw new CliError(
        "JOB_INDETERMINATE",
        "The lobby service reported an indeterminate cancel request",
        result,
        { retry: false }
      );
    }
    const status = jobPhaseOf(result);
    const data: Record<string, unknown> = {
      jobId,
      status,
      phase: typeof result.phase === "string" ? result.phase : status,
      terminal: isTerminalJob(result),
    };
    let outValue: unknown = result;
    if (waitSeconds > 0) {
      const waited = await waitForJobStatus(client, jobId, {
        waitSeconds,
        timeoutMs,
      });
      outValue = waited.status;
      data.waited = waited.projection;
      data.status = waited.projection.status;
      data.terminal = waited.projection.terminal;
      if (waited.timedOut) data.waitTimedOut = true;
    }
    await attachArtifact(data, opts, outValue);
    emitLobby(data, ctx, "lobbyImportJob");
  });
};

const lobbyCampaignPacksGetHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const campaignId = requireStringOption(opts.campaignId, "--campaign-id");
  const args: Record<string, unknown> = {
    campaignId,
    includeBuiltins: opts.builtins !== false,
  };
  const limit = parseCampaignRefLimit(opts.limit);
  if (limit !== undefined) args.limit = limit;
  if (typeof opts.cursor === "string" && opts.cursor) args.cursor = opts.cursor;

  const client = new LobbyClient(ctx.target);
  await withLobbyClient(client, async () => {
    await client.preflight("lobbyCampaignPacksGet", { timeoutMs: runtimeTimeout(opts) });
    const value = await client.call<Record<string, any>>(
      "lobbyCampaignPacksGet",
      args,
      { timeoutMs: runtimeTimeout(opts) }
    );
    const data: Record<string, unknown> = { ...value };
    await attachArtifact(data, opts, value);
    emitLobby(data, ctx, "lobbyCampaignPacksGet");
  });
};

const lobbyCampaignPacksUpdateHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const dryRun = requireDryRunOrYes(opts, "lobby-campaign-packs-update");
  if (!dryRun) requireYes(opts);
  const campaignId = requireStringOption(opts.campaignId, "--campaign-id");
  const expectedRevision = requireStringOption(
    opts.expectedRevision,
    "--expected-revision"
  );
  const patch =
    resolveJsonArg(opts) !== undefined ? await readJsonObjectOpts(opts) : {};
  const add = parseCsvList(opts.add).length ? parseCsvList(opts.add) : parseCsvList(patch.add);
  const remove = parseCsvList(opts.remove).length
    ? parseCsvList(opts.remove)
    : parseCsvList(patch.remove);
  const enabledSourcesPatch = normalizeEnabledSourcesPatch(patch.enabledSourcesPatch);
  const timeoutMs = runtimeTimeout(opts);

  const client = new LobbyClient(ctx.target);
  await withLobbyClient(client, async () => {
    await client.preflight("lobbyCampaignPacksUpdate", { timeoutMs });
    const before = await readCampaignPacksAll(client, campaignId, timeoutMs);
    if (String(before.revision) !== expectedRevision) {
      throw new CliError(
        "REVISION_MISMATCH",
        "The campaign pack revision changed; read the campaign packs again",
        { expected: expectedRevision, actual: before.revision ?? null, campaignId }
      );
    }
    const diff = diffCampaignRefs(before.refs, add, remove);

    if (dryRun) {
      const data: Record<string, unknown> = {
        campaignId,
        expectedRevision,
        before: { revision: before.revision },
        updated: false,
        write: false,
        diff: {
          add,
          remove,
          added: diff.added,
          removed: diff.removed,
          ...(enabledSourcesPatch ? { enabledSourcesPatch } : {}),
        },
      };
      await attachArtifact(data, opts, data);
      emitLobby(data, ctx, "lobbyCampaignPacksUpdate");
      return;
    }

    const write = await client.call<Record<string, any>>(
      "lobbyCampaignPacksUpdate",
      {
        campaignId,
        expectedRevision: before.revision,
        add,
        remove,
        ...(enabledSourcesPatch ? { enabledSourcesPatch } : {}),
      },
      { timeoutMs }
    );
    let after: Record<string, any> | null = null;
    let readbackError: Record<string, unknown> | undefined;
    try {
      after = await readCampaignPacksAll(client, campaignId, timeoutMs);
    } catch (error) {
      readbackError = {
        code: error instanceof CliError ? error.code : "ERR_UNEXPECTED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const data: Record<string, unknown> = {
      campaignId,
      expectedRevision,
      before: { revision: before.revision },
      updated: true,
      write,
      diff: {
        add,
        remove,
        added: diff.added,
        removed: diff.removed,
        ...(enabledSourcesPatch ? { enabledSourcesPatch } : {}),
      },
      after: after ? { revision: after.revision } : null,
      ...(readbackError ? { readbackError } : {}),
    };
    await attachArtifact(data, opts, {
      before,
      write,
      after,
      ...(readbackError ? { readbackError } : {}),
    });
    emitLobby(data, ctx, "lobbyCampaignPacksUpdate");
  });
};

const lobbyPacksReadHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const packId =
    typeof opts.packId === "string" && opts.packId.trim() ? opts.packId.trim() : null;
  const limit = parsePackLimit(opts.limit);
  const args: Record<string, unknown> = {};
  if (limit !== undefined) args.limit = limit;
  if (typeof opts.cursor === "string" && opts.cursor) args.cursor = opts.cursor;
  if (packId) {
    args.packId = packId;
    if (typeof opts.query === "string" && opts.query) args.query = opts.query;
  }

  const client = new LobbyClient(ctx.target);
  await withLobbyClient(client, async () => {
    const action = packId ? "lobbyPackRead" : "lobbyPacksList";
    await client.preflight(action, { timeoutMs: runtimeTimeout(opts) });
    const value = await client.call<Record<string, any>>(
      action,
      args,
      { timeoutMs: runtimeTimeout(opts) }
    );
    const data: Record<string, unknown> = packId
      ? projectPackPage(value)
      : projectPackList(value);
    await attachArtifact(data, opts, value);
    emitLobby(data, ctx, "lobbyPacksRead");
  });
};

const lobbyPacksDeleteHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const dryRun = requireDryRunOrYes(opts, "lobby-packs-delete");
  if (!dryRun) requireYes(opts);
  const packIds = parseCsvList(opts.packIds);
  if (packIds.length === 0) {
    throw new CliError("INPUT_INVALID", "--pack-ids requires at least one pack id");
  }
  const expectedRevision = requireStringOption(
    opts.expectedRevision,
    "--expected-revision"
  );
  const timeoutMs = runtimeTimeout(opts);

  const client = new LobbyClient(ctx.target);
  await withLobbyClient(client, async () => {
    if (dryRun) {
      await client.preflight("lobbyPacksDeletePreview", { timeoutMs });
      const preview = await client.call<Record<string, any>>(
        "lobbyPacksDeletePreview",
        { packIds, expectedRevision },
        { timeoutMs }
      );
      const data: Record<string, unknown> = { ...preview };
      await attachArtifact(data, opts, preview);
      emitLobby(data, ctx, "lobbyPacksDelete");
      return;
    }

    await client.preflight("lobbyPacksDelete", { timeoutMs });
    const list = await client.call<Record<string, any>>(
      "lobbyPacksList",
      { limit: 1 },
      { timeoutMs }
    );
    if (String(list.revision) !== expectedRevision) {
      throw new CliError(
        "REVISION_MISMATCH",
        "The content library revision changed; read the library again",
        { expected: expectedRevision, actual: list.revision ?? null }
      );
    }
    const write = await client.call<Record<string, any>>(
      "lobbyPacksDelete",
      { packIds, expectedRevision: list.revision },
      { timeoutMs }
    );
    let after: Record<string, any> | null = null;
    let readbackError: Record<string, unknown> | undefined;
    try {
      after = await client.call<Record<string, any>>(
        "lobbyPacksList",
        { limit: 1 },
        { timeoutMs }
      );
    } catch (error) {
      readbackError = {
        code: error instanceof CliError ? error.code : "ERR_UNEXPECTED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const data: Record<string, unknown> = {
      packIds,
      before: { revision: list.revision },
      deleted: true,
      write,
      after: after ? { revision: after.revision } : null,
      ...(readbackError ? { readbackError } : {}),
    };
    await attachArtifact(data, opts, {
      write,
      after,
      ...(readbackError ? { readbackError } : {}),
    });
    emitLobby(data, ctx, "lobbyPacksDelete");
  });
};

const lobbyReturnHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  const seconds = Number.parseFloat(String(opts.timeout ?? "30"));
  const timeoutMs =
    (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 30) : 30) * 1000;
  const result = await returnToLobby(ctx, {
    endpoint: endpointOf(command),
    timeoutMs,
  });
  emitLobby(result.data, ctx, "lobbyReturn");
};

interface LobbyCommandSpec {
  name: string;
  description: string;
  handler: MtHandler;
  timeoutDefault?: string;
  pageKinds?: PageKind[];
  configure?: (command: Command) => void;
}

function registerLobbyCommand(
  program: Command,
  ctx: MtCommandContext,
  spec: LobbyCommandSpec
): void {
  const command = program.command(spec.name).description(spec.description);
  command.option(
    "--timeout <ms>",
    "Runtime call timeout in milliseconds",
    spec.timeoutDefault ?? "30000"
  );
  command.option("--out <path>", "Write the complete result JSON to this path");
  spec.configure?.(command);
  command.action(async function (this: Command) {
    await runLobbyHandler(this, ctx, spec.handler, spec.pageKinds);
  });
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function registerLobbyCommands(program: Command, ctx: MtCommandContext): void {
  registerLobbyCommand(program, ctx, {
    name: "lobby-rulesets",
    description: "List the rulesets supported by the current mtcompat lobby deployment",
    handler: lobbyRulesetsHandler,
  });

  registerLobbyCommand(program, ctx, {
    name: "lobby-campaigns",
    description: "List the campaigns visible to the current mtcompat account",
    handler: lobbyCampaignsHandler,
    configure: command => {
      command.option("--limit <n>", "Page size 1..100");
      command.option("--cursor <cursor>", "Pagination cursor");
    },
  });

  registerLobbyCommand(program, ctx, {
    name: "lobby-import-start",
    description: "Inspect or start a world or collection import into the mtcompat lobby",
    handler: lobbyImportStartHandler,
    timeoutDefault: "60000",
    configure: command => {
      command.option("--dry-run", "Inspect the plan without starting a job");
      command.option("--yes", "Confirm the import after user approval");
      command.option("--expected-plan-sha256 <hash>", "planSha256 from the dry run");
      command.option("--json <json>", "Import parameters JSON or @file path");
      command.option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)");
      command.option(
        "--allow-root <dir>",
        "Additional allowed source root (repeatable)",
        collect,
        []
      );
      command.option("--wait <seconds>", "Wait for the job to finish (1..600)");
    },
  });

  registerLobbyCommand(program, ctx, {
    name: "lobby-import-job",
    description: "Read or cancel an mtcompat lobby import job",
    handler: lobbyImportJobHandler,
    configure: command => {
      command.requiredOption("--job-id <id>", "Import job id");
      command.requiredOption(
        "--expected-url-digest <digest>",
        "urlDigest of the lobby page that started the job"
      );
      command.option("--action <action>", "status or cancel", "status");
      command.option("--yes", "Confirm the cancel after user approval");
      command.option("--wait <seconds>", "Wait for the job to finish (1..600)");
    },
  });

  registerLobbyCommand(program, ctx, {
    name: "lobby-campaign-packs-get",
    description: "Read the pack selection and revision of one mtcompat campaign",
    handler: lobbyCampaignPacksGetHandler,
    configure: command => {
      command.requiredOption("--campaign-id <id>", "Campaign id");
      command.option("--no-builtins", "Exclude built-in packs");
      command.option("--limit <n>", "Page size 1..50");
      command.option("--cursor <cursor>", "Pagination cursor");
    },
  });

  registerLobbyCommand(program, ctx, {
    name: "lobby-campaign-packs-update",
    description: "Incrementally update the pack selection of one mtcompat campaign",
    handler: lobbyCampaignPacksUpdateHandler,
    configure: command => {
      command.requiredOption("--campaign-id <id>", "Campaign id");
      command.requiredOption("--expected-revision <rev>", "Revision from lobby-campaign-packs-get");
      command.option("--dry-run", "Show the planned diff without writing");
      command.option("--yes", "Confirm the update after user approval");
      command.option("--add <list>", "Comma-separated pack ids to add");
      command.option("--remove <list>", "Comma-separated pack ids to remove");
      command.option("--json <json>", "Patch JSON or @file path");
      command.option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)");
    },
  });

  registerLobbyCommand(program, ctx, {
    name: "lobby-packs-read",
    description: "List the mtcompat content library or preview one pack",
    handler: lobbyPacksReadHandler,
    configure: command => {
      command.option("--pack-id <id>", "Pack id; omit to list the library");
      command.option("--query <text>", "Case-insensitive entry query");
      command.option("--cursor <cursor>", "Pagination cursor");
      command.option("--limit <n>", "Page size 1..50");
    },
  });

  registerLobbyCommand(program, ctx, {
    name: "lobby-packs-delete",
    description: "Preview or delete packs from the mtcompat content library",
    handler: lobbyPacksDeleteHandler,
    configure: command => {
      command.requiredOption("--pack-ids <list>", "Comma-separated pack ids");
      command.requiredOption("--expected-revision <rev>", "Revision from lobby-packs-read");
      command.option("--dry-run", "Preview the deletion without writing");
      command.option("--yes", "Confirm the deletion after user approval");
    },
  });

  const lobbyReturn = program
    .command("lobby-return")
    .description("Leave the mtcompat play page and return to its campaign lobby");
  lobbyReturn.option("--yes", "Confirm the navigation after user approval");
  lobbyReturn.option(
    "--timeout <seconds>",
    "Total return timeout in seconds (1..30)",
    "30"
  );
  lobbyReturn.action(async function (this: Command) {
    await runLobbyHandler(this, ctx, lobbyReturnHandler, ["play", "lobby"]);
  });
}
