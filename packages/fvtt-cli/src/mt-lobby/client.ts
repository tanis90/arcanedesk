import { CliError } from "../errors.js";
import { FoundryRuntimeClient } from "../foundry-runtime.js";
import { redactLocalPaths } from "../output.js";
import { classifyUrl, loadProfileOverrides } from "../page-profile.js";
import { isTransportInterruption } from "../page-runtime.js";
import type { PageTarget } from "../page-target.js";

export const LOBBY_WRITE_ACTIONS = new Set([
  "lobbyImportRun",
  "lobbyPacksDelete",
  "lobbyCampaignPacksUpdate",
  "lobbyImportCancel",
  "navigateToLobby",
]);

const SENSITIVE_RUNTIME_CODES = new Set([
  "UNAUTHORIZED",
  "AUTH_REQUIRED",
  "LOGIN_REQUIRED",
  "SESSION_EXPIRED",
]);

const LOBBY_ACTION_FUNCTION = `function (action, args) {
  return (async () => {
    try {
      const name = String(action);
      const service = globalThis.__MT_LOBBY_SERVICE__;
      if (name === "lobbyRulesetsList") {
        if (service && typeof service[name] === "function") {
          return { ok: true, value: await service[name](args ?? {}) };
        }
        const { RULESETS } = await import(new URL("./rulesets.mjs", location.href).href);
        const rulesets = Object.entries(RULESETS && typeof RULESETS === "object" ? RULESETS : {}).map(([id, definition]) => ({
          id,
          label: typeof definition?.label === "string" ? definition.label : id,
          system: typeof definition?.system === "string" ? definition.system : null,
          ...(typeof definition?.supportLevel === "string" ? { supportLevel: definition.supportLevel } : {}),
        }));
        return { ok: true, value: { rulesets } };
      }
      if (service && typeof service[name] === "function") {
        return { ok: true, value: await service[name](args ?? {}) };
      }
      if (service && typeof service.dispatch === "function") {
        return { ok: true, value: await service.dispatch(name, args ?? {}) };
      }
      return {
        ok: false,
        code: "CAPABILITY_UNAVAILABLE",
        message: "lobby service action " + name + " is unavailable",
      };
    } catch (error) {
      return {
        ok: false,
        code: error && typeof error.code === "string" ? error.code : "LOBBY_ACTION_FAILED",
        message: error && typeof error.message === "string" ? error.message : String(error),
      };
    }
  })();
}`;

export interface LobbyPreflightState {
  url: string;
  auth: boolean;
  runtime: boolean;
  service: boolean;
  protocolVersion: number | null;
  method: boolean;
  fileInput: boolean;
}

export interface LobbyPreflightOptions {
  timeoutMs?: number;
  requireFileInput?: boolean;
}

export interface LobbyCallOptions {
  timeoutMs?: number;
  onDispatch?: () => void;
}

function preflightExpression(action: string, requireFileInput: boolean): string {
  return `(() => {
    const action = ${JSON.stringify(action)};
    const requireFileInput = ${requireFileInput ? "true" : "false"};
    const auth = globalThis.__MT_AUTH__;
    const service = globalThis.__MT_LOBBY_SERVICE__;
    const runtime = globalThis.__MT_AGENT_RUNTIME__;
    const runtimeSource = globalThis.__MT_AGENT_RUNTIME_SOURCE__;
    const isService = Boolean(service && typeof service === "object");
    return {
      url: String(globalThis.location?.href ?? ""),
      auth: Boolean(auth),
      runtime: Boolean(
        typeof runtime === "function"
        || (runtime && (typeof runtime.call === "function" || typeof runtime.invoke === "function"))
        || (typeof runtimeSource === "string" && runtimeSource.length > 0)
      ),
      service: isService,
      protocolVersion: isService
        ? (typeof service.protocolVersion === "number" ? service.protocolVersion
          : typeof service.version === "number" ? service.version : null)
        : null,
      method: isService && (typeof service[action] === "function" || typeof service.dispatch === "function"),
      fileInput: isService && typeof service.getFileInput === "function",
      requireFileInput,
    };
  })()`;
}

function safeRuntimeCode(value: unknown): string {
  return typeof value === "string" && /^[A-Z0-9_]{1,64}$/.test(value)
    ? value
    : "LOBBY_ACTION_FAILED";
}

function runtimeStatusOf(error: unknown): "timeout" | "navigated" | "error" {
  if (!(error instanceof CliError)) return "error";
  if (error.code.includes("TIMEOUT")) return "timeout";
  if (
    error.code === "ERR_CDP_EXECUTION_CONTEXT"
    || /navigat|execution context.*destroyed|frame.*detached|context.*cleared/i.test(error.message)
  ) {
    return "navigated";
  }
  return "error";
}

export function lobbyIndeterminate(
  action: string,
  error: unknown,
  message?: string
): CliError {
  return new CliError(
    "JOB_INDETERMINATE",
    message
      ?? `${action} was interrupted after CDP dispatch; inspect fresh state before any further action.`,
    { status: "indeterminate", action, runtimeStatus: runtimeStatusOf(error) },
    { retry: false }
  );
}

function normalizeTransportError(error: unknown, action: string): CliError {
  if (error instanceof CliError && error.code.includes("TIMEOUT")) {
    return new CliError(
      "TARGET_TIMEOUT",
      `The mtcompat lobby page did not answer ${action} in time`,
      { action, cause: error.code }
    );
  }
  return new CliError(
    "TARGET_CHANGED",
    `The mtcompat lobby page changed while calling ${action}; run the command again`,
    { action, cause: error instanceof CliError ? error.code : null }
  );
}

export class LobbyClient {
  private readonly runtime: FoundryRuntimeClient;

  constructor(readonly target: PageTarget) {
    this.runtime = new FoundryRuntimeClient(target);
  }

  async connect(timeoutMs = 10000): Promise<void> {
    await this.runtime.connect(timeoutMs);
  }

  close(): void {
    this.runtime.close();
  }

  async callSession<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15000
  ): Promise<T> {
    return this.runtime.callSession<T>(method, params, timeoutMs);
  }

  async preflight(
    action: string,
    options: LobbyPreflightOptions = {}
  ): Promise<LobbyPreflightState> {
    const timeoutMs = options.timeoutMs ?? 10000;
    let response: {
      result?: { value?: unknown };
      exceptionDetails?: unknown;
    };
    try {
      response = await this.callSession(
        "Runtime.evaluate",
        {
          expression: preflightExpression(action, options.requireFileInput === true),
          returnByValue: true,
          awaitPromise: true,
        },
        timeoutMs
      );
    } catch (error) {
      if (isTransportInterruption(error)) {
        throw normalizeTransportError(error, `${action} preflight`);
      }
      throw error;
    }

    if (response?.exceptionDetails) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The mtcompat lobby page could not be inspected",
        { action }
      );
    }
    const raw = response?.result?.value;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The mtcompat lobby page returned no runtime state"
      );
    }
    const state = raw as Record<string, unknown>;
    const url = typeof state.url === "string" ? state.url : this.target.url;
    const classified = classifyUrl(url, loadProfileOverrides());
    if (!classified.trusted || classified.page !== "lobby") {
      throw new CliError(
        "TARGET_CHANGED",
        "The mtcompat target is no longer on a trusted lobby page",
        { expected: "lobby", actual: { url, profile: classified.profile, page: classified.page } }
      );
    }
    if (state.auth !== true) {
      throw new CliError(
        "LOGIN_REQUIRED",
        "The mtcompat session is not signed in; sign in directly in the browser"
      );
    }
    if (state.service !== true) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The mtcompat lobby service is not installed on this page"
      );
    }
    if (state.method !== true) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        `The mtcompat lobby service does not expose ${action}`,
        { action }
      );
    }
    const protocolVersion =
      typeof state.protocolVersion === "number" ? state.protocolVersion : null;
    if (protocolVersion === null || protocolVersion < 2) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        `The mtcompat lobby service protocol ${protocolVersion ?? "unknown"} is older than required 2`,
        { protocolVersion }
      );
    }
    if (options.requireFileInput === true && state.fileInput !== true) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The mtcompat lobby service does not expose a native file input"
      );
    }
    return {
      url,
      auth: state.auth === true,
      runtime: state.runtime === true,
      service: state.service === true,
      protocolVersion,
      method: state.method === true,
      fileInput: state.fileInput === true,
    };
  }

  async call<T = unknown>(
    action: string,
    args: Record<string, unknown> = {},
    options: LobbyCallOptions = {}
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 30000;
    let dispatched = false;
    let raw: unknown;
    try {
      raw = await this.runtime.callRuntime(
        LOBBY_ACTION_FUNCTION,
        [{ value: action }, { value: args }],
        timeoutMs,
        () => {
          dispatched = true;
          options.onDispatch?.();
        }
      );
    } catch (error) {
      if (isTransportInterruption(error)) {
        if (dispatched && LOBBY_WRITE_ACTIONS.has(action)) {
          throw lobbyIndeterminate(action, error);
        }
        throw normalizeTransportError(error, action);
      }
      throw error instanceof CliError
        ? error
        : new CliError("ERR_UNEXPECTED", error instanceof Error ? error.message : String(error));
    }

    const receipt = raw as Record<string, unknown> | undefined | null;
    if (!receipt || typeof receipt !== "object" || receipt.ok !== true) {
      const code = safeRuntimeCode(receipt?.code);
      const message =
        typeof receipt?.message === "string" && receipt.message
          ? redactLocalPaths(receipt.message)
          : "The lobby action was rejected";
      if (SENSITIVE_RUNTIME_CODES.has(code)) {
        throw new CliError("LOGIN_REQUIRED", message);
      }
      throw new CliError(code, message);
    }
    return receipt.value as T;
  }
}

export async function withLobbyClient<T>(
  client: LobbyClient,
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