import { CliError } from "./errors.js";
import { FoundryRuntimeClient } from "./foundry-runtime.js";
import type { PageKind } from "./page-profile.js";
import type { PageTarget } from "./page-target.js";
import { redactLocalPaths } from "./output.js";

export interface RuntimeHandle {
  source: string | null;
  handle: boolean;
}

export interface MtCallOptions {
  requireGM?: boolean;
  timeoutMs?: number;
  page: PageKind;
}

export interface MtRuntimeInfo {
  runtime?: {
    name?: unknown;
    version?: unknown;
    protocolVersion?: unknown;
  };
  world?: {
    id?: unknown;
    title?: unknown;
  };
  system?: unknown;
  user?: {
    id?: unknown;
    name?: unknown;
    isGM?: unknown;
  };
  ready?: unknown;
  capabilities?: unknown;
  page?: unknown;
  modules?: unknown;
  moduleList?: unknown;
  shim?: unknown;
}

export interface LobbyProbe {
  auth: boolean;
  runtime: boolean;
  service: boolean;
  protocolVersion: number | null;
  fileInput: boolean;
  url: string;
}

const RUNTIME_ERROR_PATTERN = /^[A-Za-z]*Error: ([A-Z][A-Z0-9_]{1,64}): ([\s\S]*)$/;

const READ_RUNTIME_ACTIONS = new Set([
  "worldInfo",
  "doctor",
  "apiSurface",
  "apiOperationSearch",
  "staticContext",
  "playContext",
  "battleContext",
  "turnContext",
  "actorRead",
  "sceneRead",
  "contentSearch",
  "compendiumBrowse",
  "advancementPlan",
  "advancementItemPlan",
]);

const TRANSPORT_CODES = new Set([
  "ERR_CDP_COMMAND_TIMEOUT",
  "ERR_CDP_DISCONNECTED",
  "ERR_CDP_CLOSED",
  "ERR_CDP_EXECUTION_CONTEXT",
  "ERR_CDP_NOT_CONNECTED",
]);

const NAVIGATION_PATTERN = /navigat|execution context.*destroyed|frame.*detached|context.*cleared/i;

const READ_HANDLE_FUNCTION = `function () {
  globalThis.__ARCANE_CLI_RPC__ = (Number(globalThis.__ARCANE_CLI_RPC__) || 0) + 1;
  return {
    source: typeof globalThis.__MT_AGENT_RUNTIME_SOURCE__ === "string"
      ? globalThis.__MT_AGENT_RUNTIME_SOURCE__
      : null,
    handle: typeof globalThis.__MT_AGENT_RUNTIME__ === "function"
  };
}`;

const BOOT_FATAL_FUNCTION = `function () {
  const element = document.querySelector("#mt-boot-fatal [data-mt-error-code]")
    || document.getElementById("mt-boot-fatal");
  if (!element) return null;
  const code = typeof element.getAttribute === "function"
    ? element.getAttribute("data-mt-error-code")
    : null;
  return code || null;
}`;

const LOBBY_PROBE_FUNCTION = `function () {
  const auth = globalThis.__MT_AUTH__;
  const service = globalThis.__MT_LOBBY_SERVICE__;
  const runtime = globalThis.__MT_AGENT_RUNTIME__;
  const runtimeSource = globalThis.__MT_AGENT_RUNTIME_SOURCE__;
  return {
    url: String(globalThis.location?.href ?? ""),
    auth: Boolean(auth),
    runtime: Boolean(
      typeof runtime === "function"
      || (runtime && (typeof runtime.call === "function" || typeof runtime.invoke === "function"))
      || (typeof runtimeSource === "string" && runtimeSource.length > 0)
    ),
    service: Boolean(service && typeof service === "object"),
    protocolVersion: service && typeof service === "object"
      ? (typeof service.protocolVersion === "number" ? service.protocolVersion
        : typeof service.version === "number" ? service.version : null)
      : null,
    fileInput: Boolean(service && typeof service === "object" && typeof service.getFileInput === "function")
  };
}`;

function stripStackFrames(message: string): string {
  const lines = message.split("\n");
  const frame = lines.findIndex((line, index) => index > 0 && /^\s+at\s+/.test(line));
  return (frame >= 0 ? lines.slice(0, frame) : lines).join("\n").trimEnd();
}

export function parseRuntimeErrorDescription(
  description: unknown
): { code: string; message: string } | null {
  if (typeof description !== "string") return null;
  const match = RUNTIME_ERROR_PATTERN.exec(description);
  if (!match) return null;
  return { code: match[1]!, message: stripStackFrames(match[2]!) };
}

export function isWriteRuntimeAction(action: string): boolean {
  return !READ_RUNTIME_ACTIONS.has(action);
}

export function isTransportInterruption(error: unknown): boolean {
  if (!(error instanceof CliError)) return false;
  return TRANSPORT_CODES.has(error.code) || NAVIGATION_PATTERN.test(error.message);
}

function runtimeStatusOf(error: unknown): "timeout" | "navigated" | "error" {
  if (!(error instanceof CliError)) return "error";
  if (error.code.includes("TIMEOUT")) return "timeout";
  if (NAVIGATION_PATTERN.test(error.message) || error.code === "ERR_CDP_EXECUTION_CONTEXT") {
    return "navigated";
  }
  return "error";
}

function loopbackOrigin(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const match = value.match(/^(https?:\/\/)(?:localhost|127[.]0[.]0[.]1|\[::1])(:[0-9]+)?$/i);
  return match ? `${match[1]}127.0.0.1${match[2] ?? ""}` : value;
}

export function normalizeRuntimeReceipt(receipt: unknown, action: string): unknown {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return receipt;
  const value = receipt as Record<string, unknown>;
  const status = value.status;
  if (status === "completed") return value;
  if (
    status !== "rejected" &&
    status !== "partial" &&
    status !== "indeterminate"
  ) {
    return value;
  }

  const { status: _status, ...details } = value;
  const code =
    typeof value.code === "string" && value.code
      ? value.code
      : status === "rejected"
        ? "ACTION_REJECTED"
        : status === "partial"
          ? "PARTIAL_WRITE"
          : "JOB_INDETERMINATE";
  const rawMessage =
    typeof value.message === "string" && value.message
      ? value.message
      : `${action} returned status ${status}`;
  const message = rawMessage.startsWith(`${code}: `) ? rawMessage.slice(code.length + 2) : rawMessage;

  if (status === "rejected") {
    throw new CliError(code, message, details);
  }
  throw new CliError(code, message, details, { retry: false });
}

export class MtPageClient {
  private readonly runtime: FoundryRuntimeClient;
  private injection: string | undefined;
  private handshake: MtRuntimeInfo | undefined;

  constructor(readonly target: PageTarget) {
    this.runtime = new FoundryRuntimeClient(target);
  }

  async connect(timeoutMs = 10000): Promise<void> {
    await this.runtime.connect(timeoutMs);
  }

  close(): void {
    this.runtime.close();
  }

  async readRuntimeHandle(): Promise<RuntimeHandle> {
    const raw = await this.runtime.callRuntime(READ_HANDLE_FUNCTION, [], 10000);
    if (!raw || typeof raw !== "object") {
      return { source: null, handle: false };
    }
    const record = raw as Record<string, unknown>;
    return {
      source: typeof record.source === "string" ? record.source : null,
      handle: record.handle === true,
    };
  }

  async adoptRuntime(): Promise<{ version: string | null; protocolVersion: number | null }> {
    const handle = await this.readRuntimeHandle();
    if (!handle.source && !handle.handle) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The mtcompat page runtime is not installed; upgrade the mtcompat front end"
      );
    }

    if (handle.handle) {
      this.injection =
        "// mt-agent-runtime delegate v1\n" +
        "(async (action, args, options) => globalThis.__MT_AGENT_RUNTIME__(action, args, options))";
    } else {
      const source = (handle.source ?? "")
        .replace(/^\s*export\s+default\s+/, "")
        .trim()
        .replace(/;+\s*$/, "");
      try {
        new Function(`return (${source});`);
      } catch {
        throw new CliError(
          "CAPABILITY_UNAVAILABLE",
          "The mtcompat page runtime source is not a valid function expression; upgrade the mtcompat front end"
        );
      }
      if (!source) {
        throw new CliError(
          "CAPABILITY_UNAVAILABLE",
          "The mtcompat page runtime source is empty; upgrade the mtcompat front end"
        );
      }
      this.injection = source;
    }

    const info = await this.call<MtRuntimeInfo>("worldInfo", {}, {
      requireGM: false,
      page: "play",
      timeoutMs: 10000,
    });
    const runtime = info?.runtime;
    if (
      runtime?.name !== "mt-agent-runtime" ||
      typeof runtime.protocolVersion !== "number" ||
      runtime.protocolVersion < 2
    ) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The mtcompat page runtime handshake failed; upgrade the mtcompat front end",
        { runtime: runtime ?? null }
      );
    }
    this.handshake = info;
    return {
      version: typeof runtime.version === "string" ? runtime.version : null,
      protocolVersion: runtime.protocolVersion,
    };
  }

  async call<T = unknown>(
    action: string,
    args: Record<string, unknown> = {},
    options: MtCallOptions
  ): Promise<T> {
    if (!this.injection) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The mtcompat page runtime has not been adopted"
      );
    }
    const timeoutMs = options.timeoutMs ?? 30000;
    const requireGM = options.requireGM !== false;
    let dispatched = false;

    try {
      const raw = await this.runtime.callRuntime(
        this.injection,
        [
          { value: action },
          { value: args },
          { value: { requireGM, timeoutMs } },
        ],
        timeoutMs,
        () => {
          dispatched = true;
        }
      );
      return normalizeRuntimeReceipt(raw, action) as T;
    } catch (error) {
      throw this.normalizeCallError(error, action, dispatched);
    }
  }

  async worldInfo(): Promise<MtRuntimeInfo> {
    return this.call<MtRuntimeInfo>("worldInfo", {}, {
      requireGM: false,
      page: "play",
    });
  }

  async assertWorld(world: { origin: string; id: string } | undefined | null): Promise<void> {
    if (!world || typeof world.origin !== "string" || typeof world.id !== "string") {
      throw new CliError("WORLD_CHANGED", "The read state does not contain a bound world", {
        world: world ?? null,
      });
    }
    const info = this.handshake ?? (await this.worldInfo());
    const origin = this.target.classified.origin;
    if (
      info?.world?.id !== world.id ||
      loopbackOrigin(origin) !== loopbackOrigin(world.origin)
    ) {
      throw new CliError("WORLD_CHANGED", "The bound world changed; read the document again", {
        expected: world,
        current: { origin, id: info?.world?.id ?? null },
      });
    }
  }

  currentWorld(): { origin: string; id: string } {
    const id = this.handshake?.world?.id;
    return {
      origin: this.target.classified.origin,
      id: typeof id === "string" ? id : "",
    };
  }

  async readBootFatal(timeoutMs = 5000): Promise<string | null> {
    const code = await this.runtime.callRuntime(BOOT_FATAL_FUNCTION, [], timeoutMs);
    return typeof code === "string" && code ? code : null;
  }

  private normalizeCallError(error: unknown, action: string, dispatched: boolean): CliError {
    if (error instanceof CliError && error.code === "ERR_FOUNDRY_RUNTIME_EXCEPTION") {
      const details = error.details as
        | { exceptionDetails?: { exception?: { description?: unknown } } }
        | undefined;
      const description = details?.exceptionDetails?.exception?.description;
      const parsed = parseRuntimeErrorDescription(description);
      if (parsed) {
        if (parsed.code === "ACTION_UNKNOWN") {
          return new CliError(
            "CAPABILITY_UNAVAILABLE",
            `The mtcompat page runtime does not support ${action}`,
            { runtime: { action }, runtimeCode: parsed.code }
          );
        }
        return new CliError(parsed.code, redactLocalPaths(parsed.message), {
          runtime: { action },
        });
      }
      return new CliError(
        "ERR_FOUNDRY_RUNTIME_EXCEPTION",
        "Foundry runtime threw an exception",
        {
          runtime: { action },
          description:
            typeof description === "string" ? redactLocalPaths(description) : undefined,
        }
      );
    }

    if (isTransportInterruption(error)) {
      if (dispatched && isWriteRuntimeAction(action)) {
        const runtimeStatus = runtimeStatusOf(error);
        return new CliError(
          "JOB_INDETERMINATE",
          `${action} was interrupted after CDP dispatch; inspect fresh state before any further action.`,
          { status: "indeterminate", action, runtimeStatus },
          { retry: false }
        );
      }
      if (error instanceof CliError && error.code.includes("TIMEOUT")) {
        return new CliError(
          "TARGET_TIMEOUT",
          `The mtcompat page did not answer ${action} in time`,
          { action, cause: error.code }
        );
      }
      return new CliError(
        "TARGET_CHANGED",
        `The mtcompat page changed while calling ${action}; run the command again`,
        { action, cause: error instanceof CliError ? error.code : null }
      );
    }

    return error instanceof CliError
      ? error
      : new CliError("ERR_UNEXPECTED", error instanceof Error ? error.message : String(error));
  }
}

export async function withMtPage<T>(
  client: MtPageClient,
  fn: () => Promise<T>,
  connectTimeoutMs = 10000
): Promise<T> {
  try {
    await client.connect(connectTimeoutMs);
    return await fn();
  } finally {
    client.close();
  }
}

export async function probeLobby(
  source: PageTarget | FoundryRuntimeClient,
  options: { timeoutMs?: number } = {}
): Promise<LobbyProbe> {
  const ownsClient = "classified" in source;
  if (!ownsClient) {
    const raw = await source.callRuntime(LOBBY_PROBE_FUNCTION, [], options.timeoutMs ?? 10000);
    return normalizeLobbyProbe(raw);
  }

  const client = new FoundryRuntimeClient(source);
  try {
    await client.connect(options.timeoutMs ?? 10000);
    const raw = await client.callRuntime(LOBBY_PROBE_FUNCTION, [], options.timeoutMs ?? 10000);
    return normalizeLobbyProbe(raw);
  } finally {
    client.close();
  }
}

function normalizeLobbyProbe(raw: unknown): LobbyProbe {
  if (!raw || typeof raw !== "object") {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "The mtcompat lobby page returned no runtime state"
    );
  }
  const value = raw as Record<string, unknown>;
  return {
    auth: value.auth === true,
    runtime: value.runtime === true,
    service: value.service === true,
    protocolVersion:
      typeof value.protocolVersion === "number" ? value.protocolVersion : null,
    fileInput: value.fileInput === true,
    url: typeof value.url === "string" ? value.url : "",
  };
}