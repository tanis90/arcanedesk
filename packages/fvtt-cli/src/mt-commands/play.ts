import type { Command } from "commander";
import { CliError } from "../errors.js";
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
import {
  advancementPlanHandler,
  compendiumBrowseHandler,
  contentSearchHandler,
  executeActionHandler,
  pageEvalHandler,
  playContextHandler,
  staticContextHandler,
} from "../mt-play/commands/play.js";
import type { MtCommandContext } from "./index.js";
import type { MtHandler } from "../mt-play/types.js";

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

function registerShared(
  program: Command,
  name: string,
  handlers: Record<string, MtHandler>,
  handler: MtHandler,
  configure: (command: Command) => void
): void {
  const command = subcommand(program, name);
  configure(command);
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
  command.action(async function (this: Command) {
    await route(this, async () => {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        `${name} is available on mtcompat pages only`
      );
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

  const reloadCommand = subcommand(program, "page-reload");
  makeOptionOptional(reloadCommand, "--expected-origin");
  makeOptionOptional(reloadCommand, "--expected-world");

  const executeTurnCommand = subcommand(program, "execute-turn");
  makeOptionOptional(executeTurnCommand, "--json");
  addOption(executeTurnCommand, "--yes", "Confirm the write after user approval");
  addOption(subcommand(program, "battle-context"), "--out <path>", "Write the complete battle context JSON to this path");
  addOption(subcommand(program, "turn-context"), "--out <path>", "Write the complete turn context JSON to this path");

  registerShared(program, "world-info", handlers, worldInfoHandler, command => {
    addOption(command, "--out <path>", "Write the complete world info JSON to this path");
  });

  registerShared(program, "actor-read", handlers, actorReadHandler, command => {
    const jsonOption = command.options.find(option => option.long === "--json");
    if (jsonOption) jsonOption.mandatory = false;
    addOption(command, "--actor-uuid <uuid>", "Exact Actor UUID");
    addOption(command, "--include <list>", "Comma-separated projections: items,resources,prototypeToken,sceneTokens");
    addOption(command, "--limit <n>", "Page size 1..100", "30");
    addOption(command, "--cursor <cursor>", "Projection cursor from a previous page");
    addOption(command, "--state-out <file>", "Write the complete readState JSON to this file");
  });

  registerShared(program, "actor-create", handlers, actorCreateHandler, command => {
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
      addOption(command, "--actor-uuid <uuid>", "Exact Actor UUID");
      addOption(command, "--read-state <file>", "readState file written by actor-read --state-out");
      addOption(command, "--request-id <id>", "Idempotent request identity");
      addOption(command, "--yes", "Confirm the write after user approval");
      addOption(command, "--no-gm", "Not allowed on mtcompat writes");
      addOption(command, "--out <path>", "Write the complete write receipt JSON to this path");
      if (name === "actor-edit") addAllowRoot(command);
    });
  }

  registerShared(program, "advancement-plan", handlers, advancementPlanHandler, command => {
    addOption(command, "--out <path>", "Write the complete advancement plan JSON to this path");
  });

  registerShared(program, "compendium-browse", handlers, compendiumBrowseHandler, command => {
    addOption(command, "--out <path>", "Write the complete browse result JSON to this path");
  });

  registerRouted(
    program,
    "content-search",
    "Search world or compendium content on an mtcompat play page",
    route,
    handlers,
    contentSearchHandler,
    command => {
      command.requiredOption("--json <json>", "JSON object args or @file path");
      command.option("--out <path>", "Write the complete search result JSON to this path");
    }
  );

  registerRouted(
    program,
    "scene-read",
    "Read one mtcompat Scene and optionally write its readState",
    route,
    handlers,
    sceneReadHandler,
    command => {
      command.requiredOption("--scene-uuid <uuid>", "Exact Scene UUID");
      command.option("--include <list>", "Comma-separated projections: tokens,walls,lights,tiles,notes,sounds");
      command.option("--limit <n>", "Page size 1..100", "50");
      command.option("--cursor <cursor>", "Projection cursor from a previous page");
      command.option("--state-out <file>", "Write the complete readState JSON to this file");
    }
  );

  registerRouted(
    program,
    "scene-apply",
    "Create or update an mtcompat Scene with readState guards",
    route,
    handlers,
    sceneApplyHandler,
    command => {
      command.requiredOption("--json <json>", "JSON object args or @file path");
      command.option("--read-state <file>", "readState file written by scene-read --state-out");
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
    "Set explicit conditions on mtcompat Actors or combat Tokens",
    route,
    handlers,
    conditionsSetHandler,
    command => {
      command.option("--mode <mode>", "prep or combat");
      command.requiredOption("--json <json>", "JSON object args or @file path");
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete write receipt JSON to this path");
    }
  );

  registerRouted(
    program,
    "static-context",
    "Read the mtcompat static action context with pagination",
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
    "Read the mtcompat current play context with pagination",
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
    "Resolve action references and execute one mtcompat action or sequence",
    route,
    handlers,
    executeActionHandler,
    command => {
      command.option("--action-ref <ref>", "Action reference from static-context");
      command.option("--actions <json>", "JSON array of actions or @file path");
      command.option(
        "--target-token-uuid <uuid>",
        "Target Token UUID (repeatable)",
        (value: string, previous: string[]) => [...previous, value],
        []
      );
      command.option("--input <json>", "Activity input JSON or @file path");
      command.option("--json <json>", "Activity input JSON (alias for --input)");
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
    "Evaluate an async function body in an mtcompat play page",
    route,
    handlers,
    pageEvalHandler,
    command => {
      command.requiredOption("--script <input>", "@file.js or @- (stdin)");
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
    "Apply a local or Data-path image to an mtcompat document",
    route,
    handlers,
    imageApplyHandler,
    command => {
      command.requiredOption("--json <json>", "JSON object args or @file path");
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
      command.requiredOption("--json <json>", "JSON object args or @file path");
      command.option("--read-state <file>", "readState file written by scene-read --state-out");
      command.option("--request-id <id>", "Idempotent request identity");
      command.option("--yes", "Confirm the write after user approval");
      command.option("--no-gm", "Not allowed on mtcompat writes");
      command.option("--out <path>", "Write the complete write receipt JSON to this path");
      addAllowRoot(command);
    },
    true,
    "120000"
  );
}