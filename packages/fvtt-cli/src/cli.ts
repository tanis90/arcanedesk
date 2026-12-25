#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command, CommanderError, Option } from "commander";
import { CliError, errorToJson } from "./errors.js";
import {
  FoundryRuntimeClient,
  findFoundryLoginTarget,
  findFoundryTarget,
  isFoundryGameTarget,
  isFoundryLoginTarget,
  normalizeFoundryLoginOrigin,
  withRuntimeConnection,
  type DirectAction,
  type FoundryTargetOptions,
} from "./foundry-runtime.js";
import { parseJsonInput, redactJsonSecrets, writeJson } from "./json.js";
import {
  registerMtCommands,
  routeMtmOrFoundry,
} from "./mt-commands/index.js";
import { asPageTarget, FOUNDRY_PLAY_HANDLERS } from "./mt-commands/foundry.js";
import { redactLocalPaths } from "./output.js";
import { listPageTargets, selectPageTarget } from "./page-target.js";
import { parseProfileFlag, type ProfileId } from "./page-profile.js";

interface GlobalOptions {
  host: string;
  port: string;
  targetId?: string;
  targetUrl?: string;
  foreground?: boolean;
  profile?: "auto" | ProfileId;
}

const sensitiveOutputValues = new Set<string>();

function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function writeSafeJson(value: unknown): void {
  writeJson(redactJsonSecrets(value, sensitiveOutputValues));
}

function redactJsonPaths(value: unknown): unknown {
  if (typeof value === "string") return redactLocalPaths(value);
  if (Array.isArray(value)) return value.map(redactJsonPaths);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, redactJsonPaths(nested)])
    );
  }
  return value;
}

function cdpOptions(command: Command): FoundryTargetOptions {
  const opts = command.optsWithGlobals<GlobalOptions>();
  return {
    host: opts.host,
    port: Number.parseInt(opts.port, 10),
    ...(opts.targetId ? { targetId: opts.targetId } : {}),
    ...(opts.targetUrl ? { targetUrl: opts.targetUrl } : {}),
  };
}

async function runFoundryCommand(
  command: Command,
  handler: ((command: Command, ctx: { target: ReturnType<typeof asPageTarget>; endpoint: FoundryTargetOptions }) => Promise<void>) | undefined
): Promise<void> {
  if (!handler) throw new Error("Missing Foundry command handler");
  const endpoint = cdpOptions(command);
  const target = asPageTarget(await findFoundryTarget(endpoint));
  await handler(command, { target, endpoint });
}

const MTCOMPAT_FALLBACK_CODES = new Set([
  "TARGET_UNAVAILABLE",
  "ERR_CDP_UNREACHABLE",
  "ERR_CDP_HTTP",
  "ERR_CDP_BAD_TARGET_LIST",
]);

function hasMtCompatCandidate(error: CliError): boolean {
  const candidates = (
    error.details as { candidates?: Array<{ page?: unknown }> } | undefined
  )?.candidates;
  return (
    Array.isArray(candidates) &&
    candidates.some(
      candidate =>
        candidate?.page === "play" || candidate?.page === "lobby" || candidate?.page === "auth"
    )
  );
}

async function withScreenshotRuntime<T>(
  command: Command,
  fn: (runtime: FoundryRuntimeClient) => Promise<T>,
): Promise<T> {
  const opts = command.optsWithGlobals<GlobalOptions>();
  let selection: Awaited<ReturnType<typeof selectPageTarget>>;
  try {
    selection = await selectPageTarget({
      endpoint: {
        host: opts.host,
        port: Number.parseInt(opts.port, 10),
      },
      ...(opts.targetId ? { targetId: opts.targetId } : {}),
      ...(opts.targetUrl ? { targetUrl: opts.targetUrl } : {}),
      profile: parseProfileFlag(opts.profile ?? process.env.ARCANE_FVTT_PROFILE),
      pageKinds: ["game", "join", "play", "lobby", "auth"],
    });
  } catch (error) {
    if (error instanceof CliError && MTCOMPAT_FALLBACK_CODES.has(error.code)) {
      if (error.code === "TARGET_UNAVAILABLE" && hasMtCompatCandidate(error)) throw error;
      return withRuntime(command, fn);
    }
    throw error;
  }

  if (selection.profile !== "mtcompat") return withRuntime(command, fn);

  const runtime = new FoundryRuntimeClient(selection.target);
  return withRuntimeConnection(runtime, async () => {
    if (opts.foreground) await runtime.bringToFront();
    return fn(runtime);
  });
}

async function withRuntime<T>(
  command: Command,
  fn: (runtime: FoundryRuntimeClient, target: Awaited<ReturnType<typeof findFoundryTarget>>) => Promise<T>,
  foreground = false,
): Promise<T> {
  const opts = command.optsWithGlobals<GlobalOptions>();
  const target = await findFoundryTarget(cdpOptions(command));
  const runtime = new FoundryRuntimeClient(target);
  return withRuntimeConnection(runtime, async () => {
    if (opts.foreground || foreground) {
      await runtime.bringToFront();
    }
    return await fn(runtime, target);
  });
}

async function withLoginRuntime<T>(
  command: Command,
  expectedOrigin: string,
  timeoutMs: number,
  fn: (
    runtime: FoundryRuntimeClient,
    target: Awaited<ReturnType<typeof findFoundryLoginTarget>>,
    remainingTimeoutMs: number
  ) => Promise<T>
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let target: Awaited<ReturnType<typeof findFoundryLoginTarget>> | undefined;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      target = await findFoundryLoginTarget(
        cdpOptions(command),
        expectedOrigin,
        Math.max(1, deadline - Date.now())
      );
      break;
    } catch (error) {
      if (
        !(error instanceof CliError) ||
        !["ERR_CDP_UNREACHABLE", "ERR_NO_FOUNDRY_LOGIN_TAB"].includes(error.code)
      ) {
        throw error;
      }
      lastError = errorToJson(error);
    }
    await new Promise(resolve =>
      setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now())))
    );
  }

  if (!target) {
    throw new CliError(
      "ERR_LOGIN_TIMEOUT",
      "Timed out waiting for a debuggable Foundry login tab",
      {
        expectedOrigin,
        timeoutMs,
        ...(lastError ? { lastError } : {}),
      }
    );
  }

  const runtime = new FoundryRuntimeClient(target);
  return withRuntimeConnection(runtime, async () => {
    const opts = command.optsWithGlobals<GlobalOptions>();
    if (opts.foreground) {
      await runtime.bringToFront(Math.max(1, deadline - Date.now()));
    }
    if (Date.now() >= deadline) {
      throw new CliError("ERR_LOGIN_TIMEOUT", "Login timeout elapsed before form submission", {
        expectedOrigin,
        timeoutMs,
      });
    }
    return await fn(runtime, target, Math.max(1, deadline - Date.now()));
  }, Math.max(1, Math.min(10000, deadline - Date.now())));
}

function parseTimeout(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function profileOption(): Option {
  return new Option(
    "--profile <profile>",
    "Expected page profile: auto, foundry or mtcompat (defaults to ARCANE_FVTT_PROFILE or auto)"
  ).choices(["auto", "foundry", "mtcompat"]);
}

async function readJsonOption(command: Command): Promise<Record<string, unknown>> {
  const opts = command.opts<{ json?: string; jsonFile?: string }>();
  const raw = await parseJsonInput(
    typeof opts.json === "string" && opts.json.length > 0
      ? opts.json
      : typeof opts.jsonFile === "string" && opts.jsonFile.length > 0
        ? `@${opts.jsonFile}`
        : typeof opts.json === "string"
          ? opts.json
          : undefined
  );
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("--json must be a JSON object");
  }
  return raw as Record<string, unknown>;
}

async function readFoundryPassword(passwordFile: string | undefined): Promise<string> {
  const environmentPassword = process.env.ARCANE_FVTT_PASSWORD;
  if (passwordFile && environmentPassword !== undefined) {
    throw new CliError(
      "ERR_LOGIN_PASSWORD_SOURCE",
      "Use only one password source: --password-file or ARCANE_FVTT_PASSWORD"
    );
  }
  if (!passwordFile) return environmentPassword ?? "";

  const value = await readFile(passwordFile, "utf8");
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

function directCommand(
  program: Command,
  name: string,
  description: string,
  action: DirectAction,
  argsFromCommand: (command: Command, positional: string[]) => Promise<Record<string, unknown>> | Record<string, unknown>,
  metadata: { write?: boolean } = {},
): void {
  program
    .command(name)
    .description(description)
    .option("--json", "Output JSON (default)")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "30000")
    .option("--no-gm", "Do not require the current Foundry user to be GM")
    .allowUnknownOption(false)
    .action(async function (this: Command, ...values: unknown[]) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{ timeout?: string; gm?: boolean }>();
        const commandArgCount = values.length - 1;
        const positional = values.slice(0, commandArgCount).map(value => String(value));
        const args = await argsFromCommand(this, positional);
        const data = await withRuntime(this, runtime =>
          runtime.direct(action, args, {
            timeoutMs: parseTimeout(opts.timeout, 30000),
            requireGM: opts.gm !== false,
          })
        );
        writeJson({
          ok: true,
          data,
          meta: {
            action,
            directCdp: true,
            ...(metadata.write ? { write: true } : {}),
          },
        });
      });
    });
}

async function main(): Promise<void> {
  const program = new Command();
  program.exitOverride();
  program
    .name("arcanedesk-cli")
    .description("ArcaneDesk CLI")
    .option("--host <host>", "Chrome DevTools host", process.env.ARCANE_FVTT_CDP_HOST ?? "127.0.0.1")
    .option("--port <port>", "Chrome DevTools port", process.env.ARCANE_FVTT_CDP_PORT ?? "9222")
    .option(
      "--target-id <id>",
      "Exact Chrome DevTools target id (use tabs to list ids)",
      process.env.ARCANE_FVTT_TARGET_ID
    )
    .option(
      "--target-url <url-or-origin>",
      "Exact Foundry tab URL or origin (absolute http(s) URL)",
      process.env.ARCANE_FVTT_TARGET_URL
    )
    .addOption(profileOption())
    .option(
      "--foreground",
      "Focus/activate Foundry before a command (execute-turn does this automatically)",
      process.env.ARCANE_FVTT_FOREGROUND === "1"
    )
    .showHelpAfterError();

  program
    .command("tabs")
    .description("List debuggable Chrome tabs and mark Foundry /game and login candidates")
    .option("--json", "Output JSON (default)")
    .action(async function (this: Command) {
      const options = cdpOptions(this);
      const targets = await listPageTargets(options);
      writeJson({
        ok: true,
        data: targets.map(target => ({
          id: target.id,
          type: target.type,
          title: target.title,
          url: target.url,
          foundryCandidate: isFoundryGameTarget(target, options.targetUrl),
          foundryLoginCandidate: isFoundryLoginTarget(target, options.targetUrl),
          debuggable: !!target.webSocketDebuggerUrl,
          profile: target.classified.profile,
          page: target.classified.page,
          trusted: target.classified.trusted,
        })),
      });
    });

  program
    .command("login")
    .description("Log in through a Foundry /join page by exact user name or ID")
    .requiredOption("--user <name-or-id>", "Exact Foundry user display name or user ID")
    .option(
      "--origin <url>",
      "Exact expected Foundry origin (or ARCANE_FVTT_ORIGIN)"
    )
    .option(
      "--password-file <path>",
      "Read password from a file (defaults to ARCANE_FVTT_PASSWORD or empty)"
    )
    .option("--timeout <ms>", "Total login timeout in milliseconds", "60000")
    .option("--no-gm", "Allow login as a non-Gamemaster user")
    .option("--refresh", "Reload the join page before resolving its user list")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{
          user: string;
          origin?: string;
          passwordFile?: string;
          timeout?: string;
          gm?: boolean;
          refresh?: boolean;
        }>();
        const configuredOrigin = opts.origin ?? process.env.ARCANE_FVTT_ORIGIN;
        if (!configuredOrigin) {
          throw new CliError(
            "ERR_LOGIN_ORIGIN_REQUIRED",
            "Provide --origin or ARCANE_FVTT_ORIGIN for credential-safe target selection"
          );
        }
        const expectedOrigin = normalizeFoundryLoginOrigin(configuredOrigin);
        const timeoutMs = parseTimeout(opts.timeout, 60000);
        const password = await readFoundryPassword(opts.passwordFile);
        if (password) sensitiveOutputValues.add(password);

        const result = await withLoginRuntime(
          this,
          expectedOrigin,
          timeoutMs,
          async (runtime, target, remainingTimeoutMs) => {
            const login = await runtime.login({
              userName: opts.user,
              password,
              expectedOrigin,
              timeoutMs: remainingTimeoutMs,
              requireGM: opts.gm !== false,
              refreshJoinPage: opts.refresh === true,
            });
            return { target, login };
          },
        );

        writeJson({
          ok: true,
          data: {
            target: {
              id: result.target.id,
              title: result.target.title,
              url: result.login.href,
            },
            ...result.login,
          },
          meta: { action: "login", directCdp: true },
        });
      });
    });

  program
    .command("doctor")
    .description("Check CDP, Foundry tab, GM user, system, and direct runtime prerequisites")
    .option("--json", "Output JSON (default)")
    .option("--timeout <ms>", "Runtime diagnostic timeout in milliseconds", "10000")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{ timeout?: string }>();
        const result = await withRuntime(this, async (runtime, target) => {
          const diagnostics = await runtime.direct("doctor", {}, { timeoutMs: parseTimeout(opts.timeout, 10000) });
          return { target, diagnostics };
        });
        const diagnostics = result.diagnostics as any;
        const healthy =
          diagnostics?.ready === true &&
          diagnostics?.user?.isGM === true &&
          diagnostics?.modules?.dnd5e === true &&
          diagnostics?.modules?.midiQol === true;
        writeJson({
          ok: healthy,
          data: {
            target: {
              id: result.target.id,
              title: result.target.title,
              url: result.target.url,
            },
            diagnostics,
          },
          ...(!healthy
            ? {
                error: {
                  code: "ERR_FOUNDRY_NOT_READY",
                  message: "Foundry tab is reachable but not ready for direct combat runtime",
                },
              }
            : {}),
        });
        if (!healthy) process.exitCode = 1;
      });
    });

  program
    .command("wait-ready")
    .description("Wait until a Foundry /game tab is ready for direct runtime calls")
    .option("--timeout <seconds>", "Total wait timeout in seconds", "30")
    .option("--interval <ms>", "Polling interval in milliseconds", "1000")
    .option("--no-gm", "Do not require the current Foundry user to be GM")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{ timeout?: string; interval?: string; gm?: boolean }>();
        const requireGM = opts.gm !== false;
        const deadline = Date.now() + parseTimeout(opts.timeout, 30) * 1000;
        const intervalMs = parseTimeout(opts.interval, 1000);
        let lastError: unknown;

        while (Date.now() < deadline) {
          try {
            const diagnostics = await withRuntime(this, runtime =>
              runtime.direct("doctor", {}, { timeoutMs: intervalMs, requireGM })
            );
            const record = diagnostics as any;
            if (
              record?.ready === true &&
              (!requireGM || record?.user?.isGM === true) &&
              record?.modules?.dnd5e === true &&
              record?.modules?.midiQol === true
            ) {
              writeJson({ ok: true, data: diagnostics });
              return;
            }
            lastError = diagnostics;
          } catch (error) {
            lastError = errorToJson(error);
          }
          await new Promise(resolve => setTimeout(resolve, intervalMs));
        }

        writeJson({
          ok: false,
          error: {
            code: "ERR_WAIT_READY_TIMEOUT",
            message: `Timed out waiting for Foundry${requireGM ? " GM" : ""} direct runtime readiness`,
            details: lastError,
          },
        });
        process.exitCode = 1;
      });
    });

  program
    .command("screenshot")
    .description("Capture a Foundry /game or mtcompat play/lobby/auth browser page through CDP")
    .option("--out <path>", "Write PNG/JPEG bytes to this path")
    .option("--full-page", "Capture beyond the viewport")
    .option("--format <format>", "png or jpeg", "png")
    .action(async function (this: Command) {
      const opts = this.opts<{ out?: string; fullPage?: boolean; format?: string }>();
      const format = opts.format === "jpeg" ? "jpeg" : "png";
      const result = await withScreenshotRuntime(this, runtime =>
        runtime.screenshot({ fullPage: !!opts.fullPage, format })
      );
      if (opts.out) {
        await writeFile(opts.out, Buffer.from(result.data, "base64"));
        writeJson({ ok: true, data: { path: opts.out, format: result.format } });
        return;
      }
      writeJson({ ok: true, data: result });
    });

  directCommand(program, "world-info", "Read direct world/system/user metadata", "worldInfo", () => ({}));

  program
    .command("actor-create")
    .description("Create an empty (blank) or compendium-sourced Actor with an explicit name and optional initial compendium Items")
    .option("--json <json>", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--request-id <id>", "Idempotent request identity")
    .option("--yes", "Confirm the write after user approval")
    .option("--out <path>", "Write the complete write receipt JSON to this path")
    .option("--allow-root <dir>", "Additional allowed source directory (repeatable)", collectValues, [])
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "60000")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const handler = FOUNDRY_PLAY_HANDLERS["actor-create"];
        await runFoundryCommand(this, handler);
      });
    });

  program
    .command("actor-edit")
    .description("Update bounded Actor fields (name, folder, prototype Token, HP, flat AC, base abilities) with a readState from actor-read")
    .option("--json <json>", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--actor-uuid <uuid>", "Exact Actor UUID")
    .option("--read-state <file>", "readState file written by actor-read --state-out")
    .option("--read-ref <ref>", "In-page readRef returned by actor-read / scene-read (no --state-out file needed)")
    .option("--request-id <id>", "Idempotent request identity")
    .option("--yes", "Confirm the write after user approval")
    .option("--out <path>", "Write the complete write receipt JSON to this path")
    .option("--allow-root <dir>", "Additional allowed source directory (repeatable)", collectValues, [])
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "30000")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        await runFoundryCommand(this, FOUNDRY_PLAY_HANDLERS["actor-edit"]);
      });
    });

  program
    .command("actor-grant-items")
    .description("Grant exact compendium Items to an Actor by source reference, skipping existing sources (readState from actor-read required)")
    .option("--json <json>", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--actor-uuid <uuid>", "Exact Actor UUID")
    .option("--read-state <file>", "readState file written by actor-read --state-out")
    .option("--read-ref <ref>", "In-page readRef returned by actor-read / scene-read (no --state-out file needed)")
    .option("--request-id <id>", "Idempotent request identity")
    .option("--yes", "Confirm the write after user approval")
    .option("--out <path>", "Write the complete write receipt JSON to this path")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "60000")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        await runFoundryCommand(this, FOUNDRY_PLAY_HANDLERS["actor-grant-items"]);
      });
    });

  program
    .command("advancement-plan")
    .description("Compute a class's native advancement plan read-only: automatic steps, required choices with candidate pools, spellBudget, and actorAdvanceArgs for actor-advance")
    .option("--json <json>", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--out <path>", "Write the complete advancement plan JSON to this path")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "30000")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{ timeout?: string }>();
        const args = await readJsonOption(this);
        const data = await withRuntime(this, runtime =>
          runtime.direct("advancementPlan", args, { timeoutMs: parseTimeout(opts.timeout, 30000) })
        );
        if (
          data &&
          typeof data === "object" &&
          !Array.isArray(data) &&
          (data as Record<string, unknown>).status === "rejected"
        ) {
          const rec = data as Record<string, unknown>;
          const code = typeof rec.code === "string" && rec.code ? rec.code : "ACTION_REJECTED";
          const rawMsg = typeof rec.message === "string" && rec.message ? rec.message : "advancementPlan rejected";
          const msg = rawMsg.startsWith(`${code}: `) ? rawMsg.slice(code.length + 2) : rawMsg;
          throw new CliError(code, msg, rec);
        }
        const out = this.opts<{ out?: string }>().out;
        if (typeof out === "string" && out) {
          await writeFile(out, `${JSON.stringify(data, null, 2)}\n`, "utf8");
          writeJson({
            ok: true,
            data: { ...(data as Record<string, unknown>), artifact: { path: out } },
            meta: { action: "advancementPlan", directCdp: true },
          });
          return;
        }
        writeJson({ ok: true, data, meta: { action: "advancementPlan", directCdp: true } });
      });
    });

  program
    .command("compendium-browse")
    .description("Enumerate compendium candidates read-only: class/subclass/race discovery catalogs, paged spell/item candidates, or full documents by uuids")
    .option("--json <json>", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--out <path>", "Write the complete browse result JSON to this path")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "30000")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{ timeout?: string }>();
        const rawArgs = await readJsonOption(this);
        const args = rawArgs.scope !== undefined ? rawArgs : { ...rawArgs, scope: "compendium" };
        const data = await withRuntime(this, runtime =>
          runtime.direct("compendiumBrowse", args, { timeoutMs: parseTimeout(opts.timeout, 30000) })
        );
        if (
          data &&
          typeof data === "object" &&
          !Array.isArray(data) &&
          (data as Record<string, unknown>).status === "rejected"
        ) {
          const rec = data as Record<string, unknown>;
          const code = typeof rec.code === "string" && rec.code ? rec.code : "ACTION_REJECTED";
          const rawMsg = typeof rec.message === "string" && rec.message ? rec.message : "compendiumBrowse rejected";
          const msg = rawMsg.startsWith(`${code}: `) ? rawMsg.slice(code.length + 2) : rawMsg;
          throw new CliError(code, msg, rec);
        }
        const out = this.opts<{ out?: string }>().out;
        if (typeof out === "string" && out) {
          await writeFile(out, `${JSON.stringify(data, null, 2)}\n`, "utf8");
          writeJson({
            ok: true,
            data: { ...(data as Record<string, unknown>), artifact: { path: out } },
            meta: { action: "compendiumBrowse", directCdp: true },
          });
          return;
        }
        writeJson({ ok: true, data, meta: { action: "compendiumBrowse", directCdp: true } });
      });
    });

  program
    .command("actor-read")
    .description("Read one world actor's compact summary and editing projections, returning the readState required by write actions")
    .option("--json <json>", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--actor-uuid <uuid>", "Exact Actor UUID")
    .option("--include <list>", "Comma-separated projections: items,resources,prototypeToken,sceneTokens")
    .option("--limit <n>", "Page size 1..100", "30")
    .option("--cursor <cursor>", "Projection cursor from a previous page")
    .option("--state-out <file>", "Write the complete readState JSON to this file")
    .option("--out <path>", "Write the read projection JSON to this path")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "30000")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        await runFoundryCommand(this, FOUNDRY_PLAY_HANDLERS["actor-read"]);
      });
    });

  program
    .command("actor-advance")
    .description("Advance a dnd5e Character through native class/race advancement with explicit choices")
    .option("--json <json>", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--actor-uuid <uuid>", "Exact Actor UUID")
    .option("--read-state <file>", "readState file written by actor-read --state-out")
    .option("--read-ref <ref>", "In-page readRef returned by actor-read / scene-read (no --state-out file needed)")
    .option("--request-id <id>", "Idempotent request identity")
    .option("--yes", "Confirm the write after user approval")
    .option("--out <path>", "Write the complete write receipt JSON to this path")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "60000")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        await runFoundryCommand(this, FOUNDRY_PLAY_HANDLERS["actor-advance"]);
      });
    });

  function battleContextIndex(data: any, filePath: string): Record<string, unknown> {
    const combatants = Array.isArray(data?.combatants) ? data.combatants : [];
    return {
      schema: data?.schema ?? "arcane.turn.v2",
      battleId: data?.battleId ?? null,
      path: filePath,
      combatants: combatants.map((combatant: any) => {
        const itemsByKey = new Map<string, { name: unknown; activities: unknown[] }>();
        for (const action of combatant?.actions ?? []) {
          const key = String(action?.itemId ?? action?.itemName ?? "unknown");
          if (!itemsByKey.has(key)) itemsByKey.set(key, { name: action?.itemName ?? key, activities: [] });
          itemsByKey.get(key)!.activities.push({
            id: action?.id ?? null,
            name: action?.name ?? null,
            kind: action?.kind ?? null,
            mode: action?.input?.mode ?? null,
          });
        }
        return {
          name: combatant?.name ?? null,
          side: combatant?.side ?? null,
          tokenId: combatant?.tokenId ?? null,
          items: Array.from(itemsByKey.values()),
        };
      }),
    };
  }

  program
    .command("battle-context")
    .description("Turn protocol v2: read the static battle context once per combat")
    .option("--stdout", "Print the full battle context JSON instead of writing it to a file")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "30000")
    .option("--no-gm", "Do not require the current Foundry user to be GM")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{ stdout?: boolean; timeout?: string; gm?: boolean }>();
        const data: any = await withRuntime(this, runtime =>
          runtime.direct("battleContext", {}, {
            timeoutMs: parseTimeout(opts.timeout, 30000),
            requireGM: opts.gm !== false,
          })
        );
        if (opts.stdout) {
          writeJson(data);
          return;
        }
        const battleId = typeof data?.battleId === "string" && data.battleId ? data.battleId : "unknown";
        const dir = join(process.cwd(), ".tmp");
        await mkdir(dir, { recursive: true });
        const filePath = join(dir, `battle-context-${battleId}.json`);
        await writeFile(filePath, JSON.stringify(data, null, 2));
        writeJson(battleContextIndex(data, filePath));
      });
    });

  program
    .command("turn-context")
    .description("Turn protocol v2: read the current mutable combat state")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "30000")
    .option("--no-gm", "Do not require the current Foundry user to be GM")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{ timeout?: string; gm?: boolean }>();
        const data = await withRuntime(this, runtime =>
          runtime.direct("turnContext", {}, {
            timeoutMs: parseTimeout(opts.timeout, 30000),
            requireGM: opts.gm !== false,
          })
        );
        writeJson(data);
      });
    });

  program
    .command("execute-turn")
    .description("Turn protocol v2: execute one action or actions[] sequence for the active combatant")
    .option("--json <json>", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--advance", "Advance active combat after executing the action or action sequence")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds", "120000")
    .option("--no-gm", "Do not require the current Foundry user to be GM")
    .action(async function (this: Command) {
      await routeMtmOrFoundry(this, async () => {
        const opts = this.opts<{ advance?: boolean; timeout?: string; gm?: boolean }>();
        const args = await readJsonOption(this);
        if (opts.advance) args.advance = true;
        // execute-turn may enter a human measured-template preview. Always
        // foreground Foundry in this same CDP session before submitting it.
        const data = await withRuntime(
          this,
          runtime => runtime.direct("executeTurn", args, {
            timeoutMs: parseTimeout(opts.timeout, 120000),
            requireGM: opts.gm !== false,
          }),
          true,
        );
        writeJson(data);
      });
    });

  const mtCommandContext = {
    profileFlag: parseProfileFlag(process.env.ARCANE_FVTT_PROFILE),
  };
  registerMtCommands(program, mtCommandContext);
  program.hook("preAction", (_thisCommand, actionCommand) => {
    const opts = actionCommand.optsWithGlobals<GlobalOptions>();
    mtCommandContext.profileFlag = parseProfileFlag(
      opts.profile ?? process.env.ARCANE_FVTT_PROFILE
    );
  });

  for (const command of program.commands) {
    command.addOption(profileOption());
  }

  await program.parseAsync(process.argv);
}

main().catch(error => {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode === 0 ? 0 : 2;
    return;
  }
  const json = redactJsonPaths(errorToJson(error)) as ReturnType<typeof errorToJson>;
  json.message = redactLocalPaths(json.message);
  writeSafeJson({ ok: false, error: json });
  process.exitCode = 1;
});
