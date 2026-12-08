import { CliError } from "../errors.js";
import type { LobbyClient } from "./client.js";
import type { PreparedLobbyFile } from "./file-fence.js";

export interface ImportInput {
  sourcePath: string;
  expectedKind?: "world" | "module";
  ruleset?: string;
  campaignName?: string;
  failurePolicy?: "abort" | "continue";
}

const OBJECT_GROUP = "arcane-fvtt-lobby-file";

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new CliError("INPUT_INVALID", `${name} must be a non-empty string`);
  }
  return value.trim();
}

export function validateImportInput(json: Record<string, unknown>): ImportInput {
  const sourcePath = optionalString(json.sourcePath, "sourcePath");
  if (!sourcePath) {
    throw new CliError("INPUT_INVALID", "sourcePath is required");
  }

  let expectedKind: "world" | "module" | undefined;
  const rawKind = json.expectedKind;
  if (rawKind !== undefined && rawKind !== null && rawKind !== "") {
    if (rawKind === "collection") expectedKind = "module";
    else if (rawKind === "world") expectedKind = "world";
    else {
      throw new CliError(
        "INPUT_INVALID",
        "expectedKind must be world or collection",
        { value: rawKind }
      );
    }
  }

  const ruleset = optionalString(json.ruleset, "ruleset");
  if (expectedKind !== "module" && !ruleset) {
    throw new CliError(
      "INPUT_INVALID",
      "World imports require ruleset from lobby-rulesets"
    );
  }

  const campaignName = optionalString(json.campaignName, "campaignName");
  const rawPolicy = json.failurePolicy;
  let failurePolicy: "abort" | "continue" | undefined;
  if (rawPolicy !== undefined && rawPolicy !== null && rawPolicy !== "") {
    if (rawPolicy !== "abort" && rawPolicy !== "continue") {
      throw new CliError("INPUT_INVALID", "failurePolicy must be abort or continue");
    }
    failurePolicy = rawPolicy;
  }

  const input: ImportInput = { sourcePath };
  if (expectedKind) input.expectedKind = expectedKind;
  if (ruleset) input.ruleset = ruleset;
  if (campaignName) input.campaignName = campaignName;
  if (failurePolicy) input.failurePolicy = failurePolicy;
  return input;
}

export interface SupportedRuleset {
  id: string;
  label?: string;
  system?: string | null;
}

export async function readSupportedRulesets(
  client: LobbyClient,
  timeoutMs: number
): Promise<SupportedRuleset[]> {
  const value = await client.call<unknown>("lobbyRulesetsList", {}, { timeoutMs });
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const list = Array.isArray(record.rulesets)
    ? record.rulesets
    : Array.isArray(value)
      ? value
      : [];
  const rulesets: SupportedRuleset[] = [];
  for (const item of list) {
    if (typeof item === "string" && item) {
      rulesets.push({ id: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || !entry.id) continue;
    rulesets.push({
      id: entry.id,
      ...(typeof entry.label === "string" ? { label: entry.label } : {}),
      ...(typeof entry.system === "string" ? { system: entry.system } : {}),
    });
  }
  return rulesets;
}

export function buildInspectPayload(
  input: ImportInput,
  file: PreparedLobbyFile
): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (input.campaignName) options.campaignName = input.campaignName;
  if (input.ruleset) options.ruleset = input.ruleset;
  if (input.failurePolicy) options.failurePolicy = input.failurePolicy;
  return {
    filename: file.filename,
    size: file.size,
    sha256: file.sha256,
    ...(input.expectedKind ? { expectedKind: input.expectedKind } : {}),
    options,
  };
}

export async function bindLobbyFileInput(
  client: LobbyClient,
  realPath: string,
  timeoutMs = 15000
): Promise<void> {
  let objectId: string | undefined;
  try {
    const evaluated = await client.callSession<{
      result?: { objectId?: string };
      exceptionDetails?: unknown;
    }>(
      "Runtime.evaluate",
      {
        expression: "globalThis.__MT_LOBBY_SERVICE__.getFileInput()",
        objectGroup: OBJECT_GROUP,
        returnByValue: false,
        awaitPromise: true,
        silent: true,
      },
      timeoutMs
    );
    if (evaluated?.exceptionDetails) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The lobby service did not return its hidden file input"
      );
    }
    objectId = evaluated?.result?.objectId;
    if (!objectId) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The lobby service did not return a hidden file input element"
      );
    }
    await client.callSession("DOM.enable", {}, timeoutMs);
    await client.callSession(
      "DOM.setFileInputFiles",
      { files: [realPath], objectId },
      timeoutMs
    );
  } catch (error) {
    if (
      error instanceof CliError
      && (error.code === "CAPABILITY_UNAVAILABLE" || error.code === "FILE_BIND_FAILED")
    ) {
      throw error;
    }
    throw new CliError(
      "FILE_BIND_FAILED",
      "The native file binding failed",
      { cause: error instanceof CliError ? error.code : null }
    );
  } finally {
    if (objectId) {
      await client
        .callSession("Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }, 2000)
        .catch(() => undefined);
    }
  }
}