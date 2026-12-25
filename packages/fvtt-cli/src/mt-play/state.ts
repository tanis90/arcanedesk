import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CliError } from "../errors.js";

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

export function requireRequestId(value: string | undefined): string {
  if (typeof value !== "string" || !REQUEST_ID_PATTERN.test(value)) {
    throw new CliError(
      "INPUT_INVALID",
      "--request-id must be 8..128 characters of A-Z, a-z, 0-9, dot, underscore or dash",
      { value: value ?? null }
    );
  }
  return value;
}

/**
 * Resolve an optional `--request-id`: an omitted value auto-generates a
 * collision-free id (`cli-<uuid>`) so callers do not have to invent one;
 * an explicit value is still validated against the request-id pattern.
 */
export function resolveRequestId(value: string | undefined): string {
  if (value === undefined || value === "") return `cli-${randomUUID()}`;
  return requireRequestId(value);
}

export interface ReadStateIdentity {
  actorUuid?: string;
  sceneUuid?: string;
}

export async function readReadStateFile(
  filePath: string | undefined,
  identity: ReadStateIdentity = {}
): Promise<Record<string, any>> {
  if (!filePath) {
    throw new CliError("INPUT_INVALID", "--read-state <file> is required for this write");
  }

  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    throw new CliError("READ_REF_INVALID", "Cannot read the --read-state file", {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CliError("READ_REF_INVALID", "The --read-state file is not valid JSON", {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("READ_REF_INVALID", "The --read-state file must contain a JSON object");
  }

  const state = parsed as Record<string, any>;
  const world = state.world;
  if (
    !world ||
    typeof world !== "object" ||
    typeof world.origin !== "string" ||
    typeof world.id !== "string"
  ) {
    throw new CliError("READ_REF_INVALID", "The --read-state file has no bound world");
  }

  if (identity.actorUuid !== undefined && state.actorUuid !== identity.actorUuid) {
    throw new CliError(
      "READ_REF_INVALID",
      "The --read-state file belongs to a different Actor",
      { expected: identity.actorUuid, actual: state.actorUuid ?? null }
    );
  }

  if (identity.sceneUuid !== undefined && state.sceneUuid !== identity.sceneUuid) {
    throw new CliError(
      "READ_REF_INVALID",
      "The --read-state file belongs to a different Scene",
      { expected: identity.sceneUuid, actual: state.sceneUuid ?? null }
    );
  }

  return state;
}
