import { Command } from "commander";
import { CdpSession } from "../../cdp-client.js";
import { CliError } from "../../errors.js";
import { classifyUrl, loadProfileOverrides } from "../../page-profile.js";
import { listPageTargets } from "../../page-target.js";
import { MtPageClient, probeLobby, withMtPage } from "../../page-runtime.js";
import { emitMt, options, requireYes, runtimeTimeout } from "../shared.js";
import type { MtHandler } from "../types.js";

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(1, ms)));
}

function endpointOf(command: Command): { host: string; port: number } {
  const globals = command.optsWithGlobals<{ host?: string; port?: string }>();
  const port = Number.parseInt(String(globals.port ?? "9222"), 10);
  return {
    host: globals.host ?? "127.0.0.1",
    port: Number.isFinite(port) ? port : 9222,
  };
}

function bootFatalError(code: string): CliError {
  return new CliError(
    code,
    `The mtcompat play page failed to boot (${code}); not retried`,
    { bootErrorCode: code }
  );
}

function lobbyNotReadyError(probe: unknown): CliError {
  const value = probe && typeof probe === "object" ? (probe as { auth?: boolean; service?: boolean; protocolVersion?: number | null }) : null;
  if (value?.auth && (!value.service || (value.protocolVersion !== null && value.protocolVersion !== undefined && value.protocolVersion < 2))) {
    return new CliError(
      "CAPABILITY_UNAVAILABLE",
      "The mtcompat lobby service is missing or too old on this page; upgrade the mtcompat front end",
      { service: value.service ?? null, protocolVersion: value.protocolVersion ?? null }
    );
  }
  return new CliError("TARGET_TIMEOUT", "Timed out waiting for the mtcompat lobby service", { last: probe });
}

function playReady(info: Record<string, any>): boolean {
  const worldId = info?.world?.id;
  const userId = info?.user?.id;
  return (
    info?.ready === true &&
    typeof worldId === "string" &&
    worldId.length > 0 &&
    typeof userId === "string" &&
    userId.length > 0
  );
}

export const doctorHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  if (ctx.page === "auth") {
    throw new CliError(
      "LOGIN_REQUIRED",
      "The mtcompat session is not signed in; sign in directly in the browser"
    );
  }

  if (ctx.page === "lobby") {
    const probe = await probeLobby(ctx.target, { timeoutMs: runtimeTimeout(opts) });
    if (!probe.auth) {
      throw new CliError(
        "LOGIN_REQUIRED",
        "The mtcompat session is not signed in; sign in directly in the browser"
      );
    }
    if (!probe.service) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The mtcompat lobby service is not installed on this page",
        { probe }
      );
    }
    emitMt(
      {
        auth: probe.auth,
        runtime: probe.runtime,
        service: probe.service,
        protocolVersion: probe.protocolVersion,
        fileInput: probe.fileInput,
        page: ctx.page,
      },
      ctx,
      "doctor"
    );
    return;
  }

  if (ctx.page !== "play") {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "doctor supports mtcompat play, lobby and auth pages only",
      { page: ctx.page }
    );
  }

  const client = new MtPageClient(ctx.target);
  await withMtPage(client, async () => {
    const boot = await client.readBootFatal();
    if (boot) throw bootFatalError(boot);
    await client.adoptRuntime();
    const info = await client.worldInfo();
    const data = {
      runtime: info.runtime ?? null,
      world: info.world ?? null,
      system: info.system ?? null,
      user: info.user ?? null,
      ready: playReady(info),
      capabilities: info.capabilities ?? null,
      page: info.page ?? null,
    };
    if (!data.ready) {
      throw new CliError(
        "ERR_MT_NOT_READY",
        "The mtcompat play page is reachable but not ready",
        { data }
      );
    }
    emitMt(data, ctx, "doctor");
  });
};

export const waitReadyHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const timeoutSeconds = Number.parseFloat(String(opts.timeout ?? "30"));
  const timeoutMs = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
    ? timeoutSeconds * 1000
    : 30000;
  const intervalMs = Number.parseInt(String(opts.interval ?? "1000"), 10);
  const interval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 1000;
  const deadline = Date.now() + timeoutMs;

  if (ctx.page === "auth") {
    throw new CliError(
      "LOGIN_REQUIRED",
      "The mtcompat session is not signed in; sign in directly in the browser"
    );
  }

  if (ctx.page === "lobby") {
    let last: unknown;
    while (Date.now() < deadline) {
      const rpcTimeoutMs = Math.min(5000, Math.max(250, deadline - Date.now()));
      const probe = await probeLobby(ctx.target, { timeoutMs: rpcTimeoutMs });
      if (!probe.auth) {
        throw new CliError(
          "LOGIN_REQUIRED",
          "The mtcompat session is not signed in; sign in directly in the browser"
        );
      }
      if (
        probe.service &&
        (probe.protocolVersion === null || probe.protocolVersion >= 2)
      ) {
        emitMt(
          {
            auth: probe.auth,
            runtime: probe.runtime,
            service: probe.service,
            protocolVersion: probe.protocolVersion,
            fileInput: probe.fileInput,
            page: ctx.page,
          },
          ctx,
          "waitReady"
        );
        return;
      }
      last = probe;
      await sleep(Math.min(interval, Math.max(1, deadline - Date.now())));
    }
    throw lobbyNotReadyError(last);
  }

  if (ctx.page !== "play") {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "wait-ready supports mtcompat play, lobby and auth pages only",
      { page: ctx.page }
    );
  }

  const client = new MtPageClient(ctx.target);
  await withMtPage(client, async () => {
    let adopted = false;
    let last: unknown;
    while (Date.now() < deadline) {
      const boot = await client.readBootFatal();
      if (boot) throw bootFatalError(boot);
      try {
        if (!adopted) {
          await client.adoptRuntime();
          adopted = true;
        }
        const info = await client.worldInfo();
        if (playReady(info)) {
          emitMt(info, ctx, "waitReady");
          return;
        }
        last = info;
      } catch (error) {
        if (
          error instanceof CliError &&
          ((error.code === "CAPABILITY_UNAVAILABLE" && adopted) || error.code === "ACTION_FORBIDDEN")
        ) {
          throw error;
        }
        last = error instanceof CliError ? { code: error.code, message: error.message } : error instanceof Error ? error.message : String(error);
      }
      await sleep(Math.min(interval, Math.max(1, deadline - Date.now())));
    }
    throw new CliError(
      "TARGET_TIMEOUT",
      "Timed out waiting for the mtcompat play page",
      { last }
    );
  });
};

export const loginHandler: MtHandler = async () => {
  throw new CliError(
    "LOGIN_REQUIRED",
    "mtcompat uses the browser Keycloak session; sign in directly in the panel"
  );
};

export const navigateHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  const timeoutSeconds = Number.parseFloat(String(opts.timeout ?? "30"));
  const timeoutMs = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
    ? timeoutSeconds * 1000
    : 30000;
  const targetUrl = typeof opts.url === "string" ? opts.url : "";
  const overrides = loadProfileOverrides();
  const classified = classifyUrl(targetUrl, overrides);
  if (
    classified.profile !== "mtcompat" ||
    !classified.trusted ||
    !["play", "lobby", "auth"].includes(classified.page)
  ) {
    throw new CliError(
      "PROFILE_MISMATCH",
      "navigate accepts only trusted mtcompat play, lobby or auth URLs",
      { url: targetUrl, profile: classified.profile, page: classified.page }
    );
  }

  const deadline = Date.now() + timeoutMs;
  const endpoint = endpointOf(command);
  const wsUrl = ctx.target.webSocketDebuggerUrl;
  if (!wsUrl) {
    throw new CliError("TARGET_UNAVAILABLE", "The selected target has no debugger WebSocket URL");
  }

  const session = new CdpSession(wsUrl);
  try {
    await session.connect(timeoutMs);
    await session.call("Page.navigate", { url: targetUrl }, timeoutMs);
  } finally {
    session.close();
  }

  const expectedPage = classified.page;
  let last: unknown;
  while (Date.now() < deadline) {
    await sleep(50);
    const targets = await listPageTargets(endpoint);
    const target = targets.find(entry => entry.id === ctx.target.id);
    if (!target) {
      throw new CliError(
        "TARGET_CHANGED",
        "The mtcompat target disappeared while navigating",
        { expected: targetUrl }
      );
    }
    const current = classifyUrl(target.url, overrides);
    if (!current.trusted || current.page !== expectedPage) {
      last = current;
      await sleep(50);
      continue;
    }

    if (expectedPage === "auth") {
      throw new CliError(
        "LOGIN_REQUIRED",
        "The mtcompat session is not signed in; sign in directly in the browser",
        { url: target.url }
      );
    }

    if (expectedPage === "lobby") {
      const probe = await probeLobby(target, { timeoutMs: 5000 });
      if (!probe.auth) {
        throw new CliError(
          "LOGIN_REQUIRED",
          "The mtcompat session is not signed in; sign in directly in the browser",
          { url: target.url }
        );
      }
      if (
        probe.service &&
        (probe.protocolVersion === null || probe.protocolVersion >= 2)
      ) {
        emitMt(
          {
            status: "navigated",
            from: ctx.target.url,
            to: target.url,
            page: expectedPage,
          },
          ctx,
          "navigate"
        );
        return;
      }
      last = probe;
    } else {
      let navigated = false;
      const client = new MtPageClient(target);
      try {
        await withMtPage(client, async () => {
          const boot = await client.readBootFatal();
          if (boot) throw bootFatalError(boot);
          try {
            await client.adoptRuntime();
          } catch (error) {
            // The page registers its runtime late in the boot and the handshake itself needs game/user.
            if (
              error instanceof CliError
              && (error.code === "CAPABILITY_UNAVAILABLE" || error.code === "ACTION_REJECTED")
            ) {
              last = { code: error.code, message: error.message };
              return;
            }
            throw error;
          }
          let info;
          try {
            info = await client.worldInfo();
          } catch (error) {
            // game/user are not in place yet while the SPA boots.
            if (error instanceof CliError && error.code === "ACTION_REJECTED") {
              last = { code: error.code, message: error.message };
              return;
            }
            throw error;
          }
          if (!playReady(info)) {
            last = info;
            return;
          }
          emitMt(
            {
              status: "navigated",
              from: ctx.target.url,
              to: target.url,
              page: expectedPage,
            },
            ctx,
            "navigate"
          );
          navigated = true;
        });
      } catch (error) {
        if (error instanceof CliError && error.code !== "TARGET_CHANGED") throw error;
        last = error instanceof Error ? error.message : String(error);
      }
      if (navigated) return;
    }

    await sleep(100);
  }

  if (expectedPage === "lobby") throw lobbyNotReadyError(last);
  throw new CliError(
    "TARGET_TIMEOUT",
    "Timed out waiting for the mtcompat page after navigation",
    { expected: targetUrl, last }
  );
};