import type { Command } from "commander";
import {
  buildFoundryImportScript,
  importMonsterPayload,
  searchMonsters,
  type ImportMonsterPayloadInput,
  type ImportMonsterPayloadResult,
  type MonsterOverrides,
  type MonsterSearchInput,
} from "@arcanedesk/monster-5etools";
import { CliError } from "../errors.js";
import { FoundryRuntimeClient, withRuntimeConnection } from "../foundry-runtime.js";
import { emitSuccess, redactLocalPaths, writeArtifact } from "../output.js";
import {
  emitFoundry,
  emitMt,
  options,
  parseIntegerOption,
  readObjectJson,
  rejectNoGmOnWrite,
  requireYes,
  resolveJsonArg,
  runtimeTimeout,
  withAdopted,
} from "../mt-play/shared.js";
import type { MtHandler } from "../mt-play/types.js";
import type { FoundryCommandHandler } from "./foundry.js";
import { COMMAND_SCHEMA_HELP } from "./schema-help.js";

export interface MonsterImportDeps {
  importMonsterPayload?: (
    input: ImportMonsterPayloadInput
  ) => Promise<ImportMonsterPayloadResult>;
  buildFoundryImportScript?: () => string;
}

export interface MonsterImportReceipt {
  status: "completed";
  profile: "foundry" | "mtcompat";
  actorUuid: string;
  actorId: string;
  name: string;
  source: string;
  origin: string;
  itemCount: number;
  activitiesCount: number;
  fellBackToEnglish: boolean;
  artifact?: unknown;
}

function optionalNonEmptyString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new CliError("INPUT_INVALID", `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOverrides(raw: unknown): MonsterOverrides | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliError("INPUT_INVALID", "overrides must be a JSON object");
  }
  const record = raw as Record<string, unknown>;
  const out: MonsterOverrides = {};
  if (record.name !== undefined) {
    const name = optionalNonEmptyString(record.name, "overrides.name");
    if (!name) throw new CliError("INPUT_INVALID", "overrides.name must be a non-empty string");
    out.name = name;
  }
  for (const key of ["hp", "ac", "cr"] as const) {
    if (record[key] !== undefined) {
      if (typeof record[key] !== "number" || !Number.isFinite(record[key])) {
        throw new CliError("INPUT_INVALID", `overrides.${key} must be a finite number`);
      }
      out[key] = record[key];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function readOptionalJsonPayload(opts: Record<string, any>): Promise<Record<string, any>> {
  // Support `--json` as a boolean flag (output format) alongside `--json <json>` / `--json-file <path>`
  const rawJson = resolveJsonArg(opts);
  if (rawJson === undefined) return {};
  return readObjectJson(rawJson);
}

/** Parse and validate options for `monster-search` (CLI flags take precedence over JSON payload). */
export async function parseMonsterSearchInput(
  opts: Record<string, any>
): Promise<MonsterSearchInput> {
  const jsonArgs = await readOptionalJsonPayload(opts);
  const query =
    optionalNonEmptyString(opts.query, "--query") ??
    optionalNonEmptyString(jsonArgs.query, "query");
  if (!query) {
    throw new CliError(
      "INPUT_INVALID",
      "monster-search requires --query <text> (or query in --json / --json-file)"
    );
  }
  const source =
    optionalNonEmptyString(opts.source, "--source") ??
    optionalNonEmptyString(jsonArgs.source, "source");
  const limitRaw = opts.limit !== undefined ? opts.limit : jsonArgs.limit;
  const limit = parseIntegerOption(limitRaw, "--limit", 10, 1, 30);

  return {
    query,
    limit,
    ...(source !== undefined ? { source } : {}),
  };
}

/** Parse and validate options for `monster-import` (CLI flags take precedence over JSON payload). */
export async function parseMonsterImportInput(
  opts: Record<string, any>
): Promise<ImportMonsterPayloadInput> {
  const jsonArgs = await readOptionalJsonPayload(opts);
  const id =
    optionalNonEmptyString(opts.id, "--id") ??
    optionalNonEmptyString(jsonArgs.id, "id");
  const name =
    optionalNonEmptyString(opts.name, "--name") ??
    optionalNonEmptyString(jsonArgs.name, "name");
  const source =
    optionalNonEmptyString(opts.source, "--source") ??
    optionalNonEmptyString(jsonArgs.source, "source");
  const targetFolder =
    optionalNonEmptyString(opts.targetFolder, "--target-folder") ??
    optionalNonEmptyString(jsonArgs.targetFolder, "targetFolder");
  const overrides = parseOverrides(jsonArgs.overrides);

  if (!id && !name) {
    throw new CliError(
      "INPUT_INVALID",
      "monster-import requires --id <id> or --name <name> (or id/name in --json / --json-file)"
    );
  }

  return {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(targetFolder !== undefined ? { targetFolder } : {}),
    ...(overrides !== undefined ? { overrides } : {}),
  };
}

function buildImportReceipt(
  profile: "foundry" | "mtcompat",
  raw: Record<string, any>,
  payload: ImportMonsterPayloadResult
): MonsterImportReceipt {
  const actorUuid = typeof raw.actorUuid === "string" ? raw.actorUuid : "";
  const actorId = typeof raw.actorId === "string" ? raw.actorId : "";
  const fallbackName =
    typeof payload.actorData.name === "string" && payload.actorData.name
      ? payload.actorData.name
      : payload.meta.zhName ?? payload.meta.enName;
  return {
    status: "completed",
    profile,
    actorUuid,
    actorId,
    name: typeof raw.name === "string" && raw.name ? raw.name : fallbackName,
    source: typeof raw.source === "string" && raw.source ? raw.source : payload.meta.source,
    origin: typeof raw.origin === "string" && raw.origin ? raw.origin : payload.meta.origin,
    itemCount:
      typeof raw.itemCount === "number" && Number.isFinite(raw.itemCount)
        ? raw.itemCount
        : payload.itemsData.length,
    activitiesCount:
      typeof raw.activitiesCount === "number" && Number.isFinite(raw.activitiesCount)
        ? raw.activitiesCount
        : 0,
    fellBackToEnglish:
      typeof raw.fellBackToEnglish === "boolean"
        ? raw.fellBackToEnglish
        : payload.meta.fellBackToEnglish,
  };
}

async function resolveMonsterImportPayload(
  input: ImportMonsterPayloadInput,
  deps?: MonsterImportDeps
): Promise<ImportMonsterPayloadResult> {
  const fn = deps?.importMonsterPayload ?? importMonsterPayload;
  try {
    return await fn(input);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      "MONSTER_IMPORT_FAILED",
      error instanceof Error ? error.message : String(error),
      { input }
    );
  }
}

function normalizeFoundryRuntimeError(error: unknown): never {
  if (error instanceof CliError && error.code === "ERR_FOUNDRY_RUNTIME_EXCEPTION") {
    const details = error.details as
      | { exceptionDetails?: { exception?: { description?: unknown } } }
      | undefined;
    const description = details?.exceptionDetails?.exception?.description;
    if (typeof description === "string") {
      const match = /^[A-Za-z]*Error: ([A-Z][A-Z0-9_]{1,64}): ([\s\S]*)$/.exec(description);
      if (match) {
        const message = match[2]!
          .split("\n")
          .filter((line, index) => index === 0 || !/^\s+at\s+/.test(line))
          .join("\n")
          .trim();
        throw new CliError(match[1]!, redactLocalPaths(message), {
          runtime: { action: "monsterImport" },
        });
      }
      const firstLine = description.split("\n")[0]?.replace(/^[A-Za-z]*Error:\s*/, "").trim();
      if (firstLine) {
        throw new CliError("MONSTER_IMPORT_FAILED", redactLocalPaths(firstLine), {
          runtime: { action: "monsterImport" },
        });
      }
    }
  }
  throw error;
}

/**
 * Register the pure local/offline `monster-search` command on the root CLI program.
 */
export function registerMonsterSearchCommand(program: Command): void {
  const cmd = program
    .command("monster-search")
    .description(
      "Search the bundled offline 5e.tools monster index by Chinese or English name, alias, or source book"
    )
    .option("--query <text>", "Monster search query (Chinese, English, alias, or index id)")
    .option("--source <book>", "Filter by 5e.tools source book code (e.g. MM, XMM, MPMM)")
    .option("--limit <n>", "Maximum number of results (1..30)", "10")
    .option("--out <path>", "Write the complete search result JSON to this path")
    .option("--json [json]", "JSON object args or @file path (or boolean flag for JSON output)")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .action(async function (this: Command) {
      const opts = options(this);
      const input = await parseMonsterSearchInput(opts);
      const result = searchMonsters(input);
      const data: Record<string, unknown> = { ...result };
      if (typeof opts.out === "string" && opts.out) {
        data.artifact = await writeArtifact(opts.out, result);
      }
      emitSuccess({ data, meta: { action: "monster-search", offline: true } });
    });

  const helpLines = COMMAND_SCHEMA_HELP["monster-search"];
  if (helpLines) {
    cmd.addHelpText("after", `\n${helpLines.join("\n")}\n`);
  }
}

/**
 * Standard Foundry (`/game`) handler for `monster-import`.
 */
export function createMonsterImportFoundryHandler(
  deps?: MonsterImportDeps
): FoundryCommandHandler {
  return async (command, ctx) => {
    const opts = options(command);
    requireYes(opts);
    rejectNoGmOnWrite(opts);
    const input = await parseMonsterImportInput(opts);
    const payload = await resolveMonsterImportPayload(input, deps);
    const script = (deps?.buildFoundryImportScript ?? buildFoundryImportScript)();
    const timeoutMs = runtimeTimeout(opts, 60000);
    const runtime = new FoundryRuntimeClient(ctx.target);

    await withRuntimeConnection(runtime, async () => {
      let raw: unknown;
      try {
        raw = await runtime.callRuntime(
          script,
          [{ value: JSON.stringify(payload) }],
          timeoutMs
        );
      } catch (error) {
        normalizeFoundryRuntimeError(error);
      }
      const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
      const receipt = buildImportReceipt("foundry", record, payload);
      if (typeof opts.out === "string" && opts.out) {
        receipt.artifact = await writeArtifact(opts.out, receipt);
      }
      emitFoundry(receipt, "monsterImport");
    });
  };
}

export const monsterImportFoundryHandler: FoundryCommandHandler =
  createMonsterImportFoundryHandler();

/**
 * mtcompat (`play.html`) handler for `monster-import`.
 */
export function createMonsterImportMtHandler(deps?: MonsterImportDeps): MtHandler {
  return async (command, ctx) => {
    if (ctx.page !== "play") {
      throw new CliError(
        "PAGE_UNEXPECTED",
        "monster-import requires an mtcompat play page",
        { expected: "play", page: ctx.page }
      );
    }
    const opts = options(command);
    requireYes(opts);
    rejectNoGmOnWrite(opts);
    const input = await parseMonsterImportInput(opts);
    const payload = await resolveMonsterImportPayload(input, deps);
    const scriptFn = (deps?.buildFoundryImportScript ?? buildFoundryImportScript)();
    const code =
      `const __importMonster = (${scriptFn});\n` +
      `return await __importMonster(${JSON.stringify(JSON.stringify(payload))});`;
    const timeoutMs = runtimeTimeout(opts, 60000);

    const raw = await withAdopted(ctx, client =>
      client.call<Record<string, any>>(
        "pageEval",
        { code },
        { requireGM: true, timeoutMs, page: "play" }
      )
    );
    const unwrapped =
      raw && typeof raw === "object" && raw.value && typeof raw.value === "object"
        ? (raw.value as Record<string, any>)
        : ((raw && typeof raw === "object" ? raw : {}) as Record<string, any>);
    const receipt = buildImportReceipt("mtcompat", unwrapped, payload);
    if (typeof opts.out === "string" && opts.out) {
      receipt.artifact = await writeArtifact(opts.out, receipt);
    }
    emitMt(receipt, ctx, "monsterImport");
  };
}

export const monsterImportHandler: MtHandler = createMonsterImportMtHandler();
