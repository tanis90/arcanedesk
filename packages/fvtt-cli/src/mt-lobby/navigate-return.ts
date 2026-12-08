import { CliError } from "../errors.js";
import { classifyUrl, loadProfileOverrides } from "../page-profile.js";
import { listPageTargets, type PageTarget } from "../page-target.js";
import { MtPageClient, isTransportInterruption, probeLobby, withMtPage } from "../page-runtime.js";
import type { MtHandlerContext } from "../mt-play/types.js";

export interface ReturnEndpoint {
  host: string;
  port: number;
}

export interface ReturnToLobbyOptions {
  endpoint: ReturnEndpoint;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface LobbyReadyResult {
  url: string;
  pathname: string;
  protocolVersion: number | null;
}

export interface ReturnToLobbyResult {
  alreadyInLobby: boolean;
  data: Record<string, unknown>;
}

const MAX_RETURN_TIMEOUT_MS = 30000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(1, ms)));
}

function expectedNavigation(error: unknown): boolean {
  if (!(error instanceof CliError)) return false;
  if (error.code === "NAVIGATED" || error.code === "JOB_INDETERMINATE") return true;
  return isTransportInterruption(error);
}

async function navigateWithRuntime(target: PageTarget, timeoutMs: number): Promise<void> {
  const client = new MtPageClient(target);
  await withMtPage(client, async () => {
    await client.adoptRuntime();
    try {
      const receipt = await client.call<Record<string, unknown>>(
        "navigateToLobby",
        {},
        { requireGM: false, timeoutMs, page: "play" }
      );
      if (
        receipt
        && typeof receipt === "object"
        && receipt.status !== undefined
        && receipt.status !== "completed"
      ) {
        throw new CliError(
          "JOB_INDETERMINATE",
          "navigateToLobby did not return a completed receipt; the navigation was not confirmed",
          { receipt, status: "indeterminate" },
          { retry: false }
        );
      }
    } catch (error) {
      if (expectedNavigation(error)) return;
      throw error;
    }
  });
}

interface WaitForLobbyReadyOptions {
  endpoint: ReturnEndpoint;
  targetId: string;
  expectedOrigin: string;
  deadline: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  probeTimeoutMs?: number;
}

export async function waitForLobbyReady(
  options: WaitForLobbyReadyOptions
): Promise<LobbyReadyResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const pollMs = options.pollMs ?? 100;
  const probeTimeoutMs = options.probeTimeoutMs ?? 5000;
  let lastError: CliError | null = null;
  let sawLobby = false;

  for (;;) {
    const targets = await listPageTargets(options.endpoint);
    const candidates: PageTarget[] = [];
    for (const target of targets) {
      const sameId = target.id === options.targetId;
      if (!sameId && target.classified.origin !== options.expectedOrigin) continue;
      if (!target.classified.trusted) {
        if (sameId && target.classified.profile !== null) {
          throw new CliError(
            "TARGET_CHANGED",
            "The panel navigated to an untrusted destination; no automatic replay",
            { url: target.url }
          );
        }
        continue;
      }
      if (target.classified.page === "auth") {
        throw new CliError(
          "LOGIN_REQUIRED",
          "The mtcompat session is not signed in; sign in directly in the browser"
        );
      }
      if (target.classified.page === "other") {
        throw new CliError(
          "TARGET_CHANGED",
          "The panel navigated to an unexpected destination; no automatic replay",
          { url: target.url }
        );
      }
      if (target.classified.page === "lobby") candidates.push(target);
    }
    candidates.sort((left, right) => {
      const leftSame = left.id === options.targetId ? 0 : 1;
      const rightSame = right.id === options.targetId ? 0 : 1;
      return leftSame - rightSame;
    });

    for (const candidate of candidates) {
      sawLobby = true;
      const remaining = Math.max(1, options.deadline - now());
      try {
        const probe = await probeLobby(candidate, {
          timeoutMs: Math.min(probeTimeoutMs, remaining),
        });
        if (!probe.auth) {
          lastError = new CliError(
            "LOGIN_REQUIRED",
            "The mtcompat session is not signed in; sign in directly in the browser"
          );
          continue;
        }
        if (
          !probe.service
          || (probe.protocolVersion !== null && probe.protocolVersion < 2)
        ) {
          lastError = new CliError(
            "CAPABILITY_UNAVAILABLE",
            "The mtcompat lobby service is not ready on the destination page"
          );
          continue;
        }
        const classified = classifyUrl(probe.url || candidate.url, loadProfileOverrides());
        return {
          url: probe.url || candidate.url,
          pathname: classified.pathname || candidate.classified.pathname,
          protocolVersion: probe.protocolVersion,
        };
      } catch {
        lastError = null;
      }
    }

    const current = now();
    if (current >= options.deadline) {
      if (lastError) throw lastError;
      if (sawLobby) {
        throw new CliError(
          "JOB_INDETERMINATE",
          "The lobby destination could not be confirmed within the time budget; no automatic replay",
          { status: "indeterminate" },
          { retry: false }
        );
      }
      throw new CliError(
        "JOB_INDETERMINATE",
        "The panel never reached a trusted mtcompat lobby page; no automatic replay",
        { status: "indeterminate" },
        { retry: false }
      );
    }
    await sleep(Math.max(1, Math.min(pollMs, options.deadline - current)));
  }
}

export async function returnToLobby(
  ctx: MtHandlerContext,
  options: ReturnToLobbyOptions
): Promise<ReturnToLobbyResult> {
  const now = options.now ?? Date.now;
  const overrides = loadProfileOverrides();
  const current = classifyUrl(ctx.target.url, overrides);
  const timeoutMs = Math.min(
    options.timeoutMs ?? MAX_RETURN_TIMEOUT_MS,
    MAX_RETURN_TIMEOUT_MS
  );
  const deadline = now() + timeoutMs;

  if (ctx.page === "auth" || current.page === "auth") {
    throw new CliError(
      "LOGIN_REQUIRED",
      "The mtcompat session is not signed in; sign in directly in the browser"
    );
  }

  if (ctx.page === "lobby" || current.page === "lobby") {
    await waitForLobbyReady({
      endpoint: options.endpoint,
      targetId: ctx.target.id,
      expectedOrigin: current.origin,
      deadline,
      ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    return {
      alreadyInLobby: true,
      data: { status: "completed", alreadyInLobby: true },
    };
  }

  if (ctx.page !== "play") {
    throw new CliError(
      "TARGET_CHANGED",
      "lobby-return requires a trusted mtcompat play or lobby page",
      { page: ctx.page }
    );
  }
  if (!current.campaignId) {
    throw new CliError(
      "INPUT_INVALID",
      "The mtcompat play page does not carry a ?campaign= identity; open the campaign from the lobby again"
    );
  }

  const returnPlayUrl = ctx.target.url;
  const from = { path: current.pathname, campaignId: current.campaignId };

  await navigateWithRuntime(ctx.target, timeoutMs);
  const ready = await waitForLobbyReady({
    endpoint: options.endpoint,
    targetId: ctx.target.id,
    expectedOrigin: current.origin,
    deadline,
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  return {
    alreadyInLobby: false,
    data: {
      status: "completed",
      from,
      to: { path: ready.pathname },
      returnPlayUrl,
    },
  };
}