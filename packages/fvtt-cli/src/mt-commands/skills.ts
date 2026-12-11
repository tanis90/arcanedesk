import type { Command } from "commander";
import type { CdpEndpoint } from "../cdp-client.js";
import { CliError } from "../errors.js";
import { installHubSkills } from "../mt-skills/hub-install.js";
import { listBundledSkills } from "../mt-skills/list.js";
import { pullSkills } from "../mt-skills/pull.js";
import { buildSetupData } from "../mt-skills/setup.js";
import { emitSuccess } from "../output.js";
import type { MtCommandContext } from "./index.js";

interface MtGlobalOptions {
  host?: string;
  port?: string | number;
}

interface SetupCommandOptions {
  json?: boolean;
}

interface ListCommandOptions {
  json?: boolean;
  offline?: boolean;
}

interface PullCommandOptions {
  out: string;
  revision?: string;
  offline?: boolean;
  update?: boolean;
  skillsBaseUrl?: string;
}

interface InstallCommandOptions {
  out: string;
  dryRun?: boolean;
  yes?: boolean;
  update?: boolean;
}

function cdpEndpoint(command: Command): CdpEndpoint {
  const opts = command.optsWithGlobals<MtGlobalOptions>();
  const host = typeof opts.host === "string" && opts.host.length > 0 ? opts.host : "127.0.0.1";
  const parsedPort =
    typeof opts.port === "number" ? opts.port : Number.parseInt(String(opts.port ?? ""), 10);
  return { host, port: Number.isFinite(parsedPort) ? parsedPort : 9222 };
}

function parseRevision(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new CliError("INPUT_INVALID", `--revision must be a positive integer; got ${value}`, {
      value,
    });
  }
  const revision = Number(value);
  if (!Number.isSafeInteger(revision)) {
    throw new CliError("INPUT_INVALID", `--revision is out of range: ${value}`, { value });
  }
  return revision;
}

export function registerSkillCommands(program: Command, _ctx: MtCommandContext): void {
  program
    .command("setup")
    .description("Report CLI, CDP and skills status")
    .option("--json", "emit a JSON envelope")
    .action(async (_options: SetupCommandOptions, command: Command) => {
      const data = await buildSetupData({ endpoint: cdpEndpoint(command) });
      emitSuccess({ data });
    });

  program
    .command("install")
    .description("Install or update the Arcane FVTT setup and router skills from this CLI package")
    .requiredOption("--out <dir>", "agent skills directory that will contain both skill folders")
    .option("--dry-run", "validate and print the install plan without writing")
    .option("--yes", "apply pending changes (otherwise print the plan without writing)")
    .option("--update", "replace directories previously installed by this command")
    .action(async (options: InstallCommandOptions) => {
      const data = await installHubSkills({
        out: options.out,
        dryRun: options.dryRun === true,
        yes: options.yes === true,
        update: options.update === true,
      });
      emitSuccess({ data });
    });

  const skill = program.command("skill").description("Inspect and download Arcane CLI skills");

  skill
    .command("list")
    .description("List bundled Arcane CLI skills")
    .option("--json", "emit a JSON envelope")
    .option("--offline", "use only the bundled baseline (default)")
    .action(async (options: ListCommandOptions) => {
      const data = await listBundledSkills();
      if (options.json === true) {
        emitSuccess({ data });
        return;
      }
      process.stdout.write(
        data.skills
          .map(entry => `${entry.name}\t${entry.requiresCli}\t${entry.description}`)
          .join("\n") + "\n"
      );
    });

  skill
    .command("pull")
    .description("Download and verify the Arcane CLI skills bundle")
    .requiredOption("--out <dir>", "destination directory (must not exist or be empty)")
    .option("--revision <n>", "pin a specific bundle revision")
    .option("--offline", "install from the bundled baseline without network access")
    .option("--update", "replace a directory previously created by skill pull")
    .option("--skills-base-url <url>", "override the skills base URL")
    .action(async (options: PullCommandOptions) => {
      const revision = parseRevision(options.revision);
      const data = await pullSkills({
        out: options.out,
        ...(revision !== undefined ? { revision } : {}),
        offline: options.offline === true,
        update: options.update === true,
        ...(options.skillsBaseUrl !== undefined ? { skillsBaseUrl: options.skillsBaseUrl } : {}),
      });
      emitSuccess({ data });
    });
}