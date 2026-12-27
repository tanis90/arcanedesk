import type { Command } from "commander";
import { cdpEndpointForCommand } from "../cli-runtime-context.js";
import { CliError } from "../errors.js";
import { findFoundryTarget } from "../foundry-runtime.js";
import {
  battleContextHandler,
  worldInfoHandler,
  executeTurnHandler,
  turnContextHandler,
} from "../mt-play/commands/play.js";
import {
  doctorHandler,
  loginHandler,
  navigateHandler,
  waitReadyHandler,
} from "../mt-play/commands/diagnostics.js";
import {
  actorAdvanceHandler,
  actorCreateHandler,
  actorEditHandler,
  actorGrantItemsHandler,
  actorReadHandler,
  conditionsSetHandler,
  imageApplyHandler,
  sceneApplyHandler,
  sceneReadHandler,
} from "../mt-play/commands/prep.js";
import { sceneImportHandler } from "../mt-play/commands/assets.js";
import { builderSourceAttachHandler } from "./builder-source.js";
import { registerPackBuildCommand } from "./content-pack.js";
import { monsterImportHandler } from "./monster.js";
import {
  advancementPlanHandler,
  compendiumBrowseHandler,
  contentSearchHandler,
  executeActionHandler,
  pageEvalHandler,
  playContextHandler,
  staticContextHandler,
} from "../mt-play/commands/play.js";
import { asPageTarget, FOUNDRY_PLAY_HANDLERS } from "./foundry.js";
import type { MtCommandContext } from "./index.js";
import type { MtHandler } from "../mt-play/types.js";
import { COMMAND_SCHEMA_HELP } from "./schema-help.js";

export type RouteFunction = (
  command: Command,
  foundry: () => Promise<void>
) => Promise<void>;

function addOption(
  command: Command,
  flags: string,
  description: string,
  defaultValue?: unknown
): void {
  const long = flags
    .split(/[\s,|]+/)
    .find(part => part.startsWith("--"));
  if (long && command.options.some(option => option.long === long)) return;
  if (defaultValue === undefined) {
    command.option(flags, description);
  } else {
    command.option(flags, description, defaultValue as never);
  }
}

function subcommand(program: Command, name: string): Command {
  const command = program.commands.find(entry => entry.name() === name);
  if (!command) throw new Error(`Existing command not found: ${name}`);
  return command;
}

function addAllowRoot(command: Command): void {
  if (command.options.some(option => option.long === "--allow-root")) return;
  command.option(
    "--allow-root <dir>",
    "Additional allowed source directory (repeatable)",
    (value: string, previous: string[]) => [...previous, value],
    []
  );
}

function makeOptionOptional(command: Command, long: string): void {
  const option = command.options.find(entry => entry.long === long);
  if (option) option.mandatory = false;
}

const JSON_FILE_OPTION = "--json-file <path>";
const JSON_FILE_DESCRIPTION = "JSON object args file (quoting-safe alias for --json @path)";

/**
 * Add `--json-file <path>` to a command that already declares `--json`, and
 * make `--json` optional at parse time so `--json-file` can stand alone even
 * when the base registration in `cli.ts` used `requiredOption`.
 */
function ensureJsonFileOption(command: Command): void {
  makeOptionOptional(command, "--json");
  if (!command.options.some(option => option.long === "--json")) {
    addOption(command, "--json <json>", "JSON object args or @file path");
  }
  addOption(command, JSON_FILE_OPTION, JSON_FILE_DESCRIPTION);
}

function ensureSchemaHelp(command: Command): void {
  const lines = COMMAND_SCHEMA_HELP[command.name()];
  if (!lines) return;
  command.addHelpText(
    "after",
    `\n${lines.join("\n")}\n`
  );
}

function registerShared(
  program: Command,
  name: string,
  handlers: Record<string, MtHandler>,
  handler: MtHandler,
  configure: (command: Command) => void
): void {
  const command = subcommand(program, name);
  configure(command);
  ensureSchemaHelp(command);
  handlers[name] = handler;
}

function registerRouted(
  program: Command,
  name: string,
  description: string,
  route: RouteFunction,
  handlers: Record<string, MtHandler>,
  handler: MtHandler,
  configure: (command: Command) => void,
  includeTimeout = true,
  timeoutDefault = "30000"
): void {
  const command = program.command(name).description(description);
  if (includeTimeout) {
    command.option("--timeout <ms>", "Runtime call timeout in milliseconds", timeoutDefault);
  }
  configure(command);
  ensureSchemaHelp(command);
  command.action(async function (this: Command) {
    await route(this, async () => {
      const foundryHandler = FOUNDRY_PLAY_HANDLERS[name];
      if (foundryHandler) {
        const endpoint = cdpEndpointForCommand(this);
        const target = asPageTarget(await findFoundryTarget(endpoint));
        await foundryHandler(this, { target, endpoint });
        return;
      }
      throw new CliError("CAPABILITY_UNAVAILABLE", `${name} is available on mtcompat pages only`);
    });
  });
  handlers[name] = handler;
}

export function registerPlayCommands(
  program: Command,
  _ctx: MtCommandContext,
  handlers: Record<string, MtHandler>,
  route: RouteFunction
): void {
  handlers.doctor = doctorHandler;
  handlers["wait-ready"] = waitReadyHandler;
  handlers.login = loginHandler;
  handlers["execute-turn"] = executeTurnHandler;
  handlers["battle-context"] = battleContextHandler;
  handlers["turn-context"] = turnContextHandler;

  const loginCommand = subcommand(program, "login");
  makeOptionOptional(loginCommand, "--user");
  makeOptionOptional(loginCommand, "--origin");

  const executeTurnCommand = subcommand(program, "execute-turn");
  ensureJsonFileOption(executeTurnCommand);
  addOption(executeTurnCommand, "--yes", "Confirm the write after user approval");
  addOption(subcommand(program, "battle-context"), "--out <path>", "Write the complete battle context JSON to this path");
  addOption(subcommand(program, "turn-context"), "--out <path>", "Write the complete turn context JSON to this path");

  registerShared(program, "world-info", handlers, worldInfoHandler, command => {
    addOption(command, "--out <path>", "Write the complete world info JSON to this path");
  });

  registerShared(program, "actor-read", handlers, actorReadHandler, command => {
    ensureJsonFileOption(command);
    addOption(command, "--actor-uuid <uuid>", "Exact Actor UUID");
    addOption(command, "--include <list>", "Comma-separated projections: items,resources,prototypeToken,sceneTokens");
    addOption(command, "--limit <n>", "Page size 1..100", "30");
    addOption(command, "--cursor <cursor>", "Projection cursor from a previous page");
    addOption(command, "--state-out <file>", "Write the complete readState JSON to this file");
    addOption(command, "--out <path>", "Write the read projection JSON to this path");
  });

  registerShared(program, "actor-create", handlers, actorCreateHandler, command => {
    ensureJsonFileOption(command);
    addOption(command, "--request-id <id>", "Idempotent request identity");
    addOption(command, "--yes", "Confirm the write after user approval");
    addOption(command, "--no-gm", "Not allowed on mtcompat writes");
    addOption(command, "--out <path>", "Write the complete write receipt JSON to this path");
    addAllowRoot(command);
  });

  for (const name of ["actor-edit", "actor-grant-items", "actor-advance"] as const) {
    const handler =
      name === "actor-edit"
        ? actorEditHandler
        : name === "actor-grant-items"
          ? actorGrantItemsHandler
          : actorAdvanceHandler;
    registerShared(program, name, handlers, handler, command => {
      ensureJsonFileOption(command);
      addOption(command, "--actor-uuid <uuid>", "Exact Actor UUID");
      addOption(command, "--read-state <file>", "readState file written by actor-read --state-out");
      addOption(command, "--read-ref <ref>", "In-page readRef returned by actor-read / scene-read (no --state-out file needed)");
      addOption(command, "--request-id <id>", "Idempotent request identity");
      addOption(command, "--yes", "Confirm the write after user approval");
      addOption(command, "--no-gm", "Not allowed on mtcompat writes");
      addOption(command, "--out <path>", "Write the complete write receipt JSON to this path");
      if (name === "actor-edit") addAllowRoot(command);
    });
  }

  registerShared(program, "advancement-plan", handlers, advancementPlanHandler, command => {
    ensureJsonFileOption(command);
    addOption(command, "--out <path>", "Write the complete advancement plan JSON to this path");
  });

  registerShared(program, "compendium-browse", handlers, compendiumBrowseHandler, command => {
    ensureJsonFileOption(command);
    addOption(command, "--out <path>", "Write the complete browse result JSON to this path");
  });

  registerRouted(
    program,
    "content-search",
    "Search world or compendium content on a Foundry /game page or mtcompat play page",
    route,
    handlers,
    contentSearchHandler,
    command => {
      ensureJsonFileOption(command);
      command.option("--out <path>", "Write the complete search result JSON to this path");
    }
  );

  registerRouted(
    program,
    "scene-read",
    "Read one Scene and optionally write its readState",
    route,
    handlers,
    sceneReadHandler,
    command => {
      ensureJsonFileOption(command);
      command.option("--scene-uuid <uuid>", "Exact Scene UUID");
      command.option("--include <list>", "Comma-separated projections: tokens,walls,lights,tiles,notes,sounds");
      command.option("--limit <n>", "Page size 1..100", "50");
      command.option("--cursor <cursor>", "Projection cursor from a previous page");
      command.option("--state-out <file>", "Write the complete readState JSON to this file");
      command.option("--out <path>", "Write the read projection JSON to this path");
    }
  );

  registerRouted(
    program,
    "scene-apply",
    "Create or update a Scene with readState guards",
    route,
    handlers,
    sceneApplyHandler,
    command => {
      ensureJsonFileOption(command);
      command.option("--read-state <file>", "readState file written by scene-read --state-out");
      command.option("--read-ref <ref>", "In-page readRef returned by actor-read / scene-read (no --state-out file needed)");
      command.option("--request-id <id>", "Idempotent request identity");
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete write receipt JSON to this path");
      addAllowRoot(command);
    }
  );

  registerRouted(
    program,
    "conditions-set",
    "Set explicit conditions on Actors or combat Tokens",
    route,
    handlers,
    conditionsSetHandler,
    command => {
      command.option("--mode <mode>", "prep or combat (defaults to prep on standard Foundry)");
      ensureJsonFileOption(command);
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete write receipt JSON to this path");
    }
  );

  registerRouted(
    program,
    "static-context",
    "Read the static action context with pagination",
    route,
    handlers,
    staticContextHandler,
    command => {
      command.option("--token-uuid <uuid>", "Filter to one Token UUID");
      command.option("--action-query <text>", "Case-insensitive action query");
      command.option("--offset <n>", "Action offset", "0");
      command.option("--limit <n>", "Action page size 1..100", "50");
      command.option("--out <path>", "Write the complete static context JSON to this path");
    }
  );

  registerRouted(
    program,
    "play-context",
    "Read the current play context with pagination",
    route,
    handlers,
    playContextHandler,
    command => {
      command.option("--view <view>", "current or turn", "current");
      command.option("--token-uuid <uuid>", "Filter to one Token UUID");
      command.option("--action-query <text>", "Case-insensitive action query");
      command.option("--offset <n>", "Action offset", "0");
      command.option("--limit <n>", "Action page size 1..100", "50");
      command.option("--out <path>", "Write the complete play context JSON to this path");
    }
  );

  registerRouted(
    program,
    "execute-action",
    "Resolve action references and execute one action or sequence",
    route,
    handlers,
    executeActionHandler,
    command => {
      command.option("--action-ref <ref>", "Action reference from static-context");
      command.option("--actions <json>", "JSON array of actions or @file path");
      command.option("--actions-file <path>", "JSON array of actions file (quoting-safe alias for --actions @path)");
      command.option(
        "--target-token-uuid <uuid>",
        "Target Token UUID (repeatable)",
        (value: string, previous: string[]) => [...previous, value],
        []
      );
      command.option("--input <json>", "Activity input JSON or @file path");
      command.option("--input-file <path>", "Activity input JSON file (quoting-safe alias for --input @path)");
      ensureJsonFileOption(command);
      command.option("--resolution <mode>", "auto or narrative", "auto");
      command.option("--advance", "Advance the turn after the action completes");
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete write receipt JSON to this path");
    }
  );

  registerRouted(
    program,
    "page-eval",
    "Evaluate an async function body in the current page",
    route,
    handlers,
    pageEvalHandler,
    command => {
      command.option("--script <input>", "@file.js or @- (stdin)");
      command.option("--script-file <path>", "JS script file path (PowerShell-safe alias for --script @file.js)");
      command.option("--yes", "Confirm the execution after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete page-eval receipt JSON to this path");
    }
  );

  registerRouted(
    program,
    "navigate",
    "Navigate to a trusted mtcompat play, lobby or auth URL",
    route,
    handlers,
    navigateHandler,
    command => {
      command.requiredOption("--url <url>", "Trusted mtcompat URL");
      command.option("--yes", "Confirm the navigation after user approval");
      command.option("--timeout <seconds>", "Total navigation timeout in seconds", "30");
    },
    false
  );

  registerRouted(
    program,
    "image-apply",
    "Apply a local or Data-path image to a document",
    route,
    handlers,
    imageApplyHandler,
    command => {
      ensureJsonFileOption(command);
      command.option("--request-id <id>", "Idempotent request identity");
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete write receipt JSON to this path");
      addAllowRoot(command);
    },
    true,
    "60000"
  );

  registerRouted(
    program,
    "scene-import",
    "Import a Foundry scene JSON, UVTT map or image as an mtcompat Scene",
    route,
    handlers,
    sceneImportHandler,
    command => {
      ensureJsonFileOption(command);
      command.option("--read-state <file>", "readState file written by scene-read --state-out");
      command.option("--read-ref <ref>", "In-page readRef returned by actor-read / scene-read (no --state-out file needed)");
      command.option("--request-id <id>", "Idempotent request identity");
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete write receipt JSON to this path");
      addAllowRoot(command);
    },
    true,
    "120000"
  );

  registerRouted(
    program,
    "builder-source-attach",
    "Publish world Items into a homebrew compendium pack (standard Foundry) or attach them to the campaign via the mtcompat lobby",
    route,
    handlers,
    builderSourceAttachHandler,
    command => {
      command.option("--pack <pack>", "Optional collectionId, moduleId, or display title for the target homebrew Item pack");
      ensureJsonFileOption(command);
      command.option("--dry-run", "Preview the planned pack and items without writing");
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete attach receipt JSON to this path");
    },
    true,
    "120000"
  );

  registerRouted(
    program,
    "monster-import",
    "Fetch a 5e.tools monster (auto-fallback Chinese -> English), convert to dnd5e 5.x Actor + Activities, and import into Foundry or mtcompat",
    route,
    handlers,
    monsterImportHandler,
    command => {
      command.option("--id <id>", "Exact 5e.tools monster index ID (e.g. intellect-devourer:mm)");
      command.option("--name <name>", "Monster name in Chinese or English");
      command.option("--source <book>", "5e.tools source book code (e.g. MM, XMM, MPMM)");
      command.option("--target-folder <folder>", "Target Foundry Actor folder name");
      ensureJsonFileOption(command);
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on writes");
      command.option("--out <path>", "Write the complete import receipt JSON to this path");
    },
    true,
    "60000"
  );

  registerPackBuildCommand(program, route, handlers, FOUNDRY_PLAY_HANDLERS);
}
