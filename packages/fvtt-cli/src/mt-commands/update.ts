import type { Command } from "commander";
import type { CdpEndpoint } from "../cdp-client.js";
import { CliError, errorToJson } from "../errors.js";
import { buildUpdateCheck } from "../mt-updates/check.js";
import {
  describeNpmInstall,
  fetchNpmLatestVersion,
  installCliVersion,
  isNewerVersion,
  npmLookupError,
  verifyInstalledCli,
  assertExactVersion,
  resolveNpmRegistry,
  type NpmLatestLookup,
} from "../mt-updates/npm.js";
import { runCaptured, truncateOutput } from "../mt-updates/process.js";
import {
  applySkillsUpdate,
  planSkillsUpdate,
  type SkillsUpdateReport,
} from "../mt-updates/skills.js";
import { readCliVersion } from "../mt-skills/baseline.js";
import { emitSuccess } from "../output.js";
import type { MtCommandContext } from "./index.js";

interface UpdateGlobalOptions {
  host?: string;
  port?: string | number;
}

interface UpdateCommandOptions {
  check?: boolean;
  dryRun?: boolean;
  json?: boolean;
  out?: string;
  revision?: string;
}

interface UpdateCliOptions {
  version?: string;
  dryRun?: boolean;
  json?: boolean;
}

interface UpdateSkillsOptions {
  out?: string;
  revision?: string;
  dryRun?: boolean;
  json?: boolean;
}

interface CliUpdatePlan {
  source: "npm" | "flag";
  registry: string;
  from: string;
  to: string;
  updateAvailable: boolean;
}

interface CliUpdateReport {
  dryRun: boolean;
  source: "npm" | "flag";
  registry: string;
  from: string;
  to: string;
  install: string;
  updateAvailable: boolean;
  updated: boolean;
  skippedReason?: "up-to-date";
  verifiedVersion?: string;
}

type UpdateStage = { status: string; [key: string]: unknown };

interface UpdateStages {
  cli: UpdateStage;
  skills: UpdateStage;
}

type LineWriter = (line: string) => void;

function cdpEndpoint(command: Command): CdpEndpoint {
  const opts = command.optsWithGlobals<UpdateGlobalOptions>();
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function planCliUpdate(
  requestedVersion: string | undefined,
  env: NodeJS.ProcessEnv
): Promise<CliUpdatePlan> {
  const current = readCliVersion();
  if (requestedVersion !== undefined) {
    const target = assertExactVersion(requestedVersion, "--version");
    if (target !== current && !isNewerVersion(target, current)) {
      throw new CliError(
        "INPUT_INVALID",
        `Refusing to downgrade arcanedesk-cli from ${current} to ${target}`,
        { current, requested: target }
      );
    }
    return {
      source: "flag",
      registry: resolveNpmRegistry(env),
      from: current,
      to: target,
      updateAvailable: target !== current,
    };
  }

  const lookup: NpmLatestLookup = await fetchNpmLatestVersion({ env });
  if (lookup.latestVersion === null) throw npmLookupError(lookup);
  return {
    source: "npm",
    registry: lookup.registry,
    from: current,
    to: lookup.latestVersion,
    updateAvailable: isNewerVersion(lookup.latestVersion, current),
  };
}

function writeCliPlan(plan: CliUpdatePlan, write: LineWriter): void {
  const source = plan.source === "npm" ? `npm latest (${plan.registry})` : "--version";
  write(`Source: ${source}`);
  write(`Current: ${plan.from}`);
  write(`Target: ${plan.to}`);
}

async function executeCliUpdate(plan: CliUpdatePlan, env: NodeJS.ProcessEnv): Promise<void> {
  await installCliVersion(plan.to, { env });
  await verifyInstalledCli(plan.to, { env });
}

async function runCliUpdate(
  options: { requestedVersion?: string; dryRun?: boolean; env?: NodeJS.ProcessEnv },
  write: LineWriter
): Promise<CliUpdateReport> {
  const env = options.env ?? process.env;
  const dryRun = options.dryRun === true;
  const plan = await planCliUpdate(options.requestedVersion, env);
  writeCliPlan(plan, write);

  const base: CliUpdateReport = {
    dryRun,
    source: plan.source,
    registry: plan.registry,
    from: plan.from,
    to: plan.to,
    install: describeNpmInstall(plan.to),
    updateAvailable: plan.updateAvailable,
    updated: false,
  };

  if (!plan.updateAvailable) {
    write(
      plan.source === "npm"
        ? `npm latest is ${plan.to}; arcanedesk-cli ${plan.from} is not older`
        : `arcanedesk-cli ${plan.from} is already at the requested version ${plan.to}`
    );
    return { ...base, skippedReason: "up-to-date" };
  }
  if (dryRun) {
    write(`dry-run: would run ${base.install}`);
    return base;
  }

  write(`running: ${base.install}`);
  await executeCliUpdate(plan, env);
  write(`verified: arcanedesk-cli --version = ${plan.to}`);
  return { ...base, updated: true, verifiedVersion: plan.to };
}

function writeSkillsReport(report: SkillsUpdateReport, write: LineWriter): void {
  const previous =
    report.previousRevision === null ? "not installed" : `r${report.previousRevision}`;
  write(`Skills directory: ${report.out}`);
  write(`Skills revision: ${previous} → r${report.revision} (${report.files} files)`);
  if (report.dryRun) {
    write("dry-run: no skills files were written");
  } else if (report.updated) {
    write(`skills updated to r${report.revision}`);
  } else {
    write(`skills already at r${report.revision}; directory re-verified`);
  }
}

async function runSkillsUpdate(
  options: {
    out?: string;
    revision?: number;
    dryRun?: boolean;
    env?: NodeJS.ProcessEnv;
    cliVersion?: string;
  },
  write: LineWriter
): Promise<SkillsUpdateReport> {
  const env = options.env ?? process.env;
  const report = options.dryRun === true
    ? await planSkillsUpdate({
        ...(options.out !== undefined ? { out: options.out } : {}),
        ...(options.revision !== undefined ? { revision: options.revision } : {}),
        env,
        ...(options.cliVersion !== undefined ? { cliVersion: options.cliVersion } : {}),
      }).then(plan => ({
        dryRun: true,
        out: plan.out,
        source: plan.source,
        revision: plan.revision,
        previousRevision: plan.previousRevision,
        managed: plan.managed,
        update: plan.update,
        updated: plan.previousRevision === null || plan.revision > plan.previousRevision,
        minCliVersion: plan.minCliVersion,
        bundle: plan.bundle,
        files: plan.files,
      }))
    : await applySkillsUpdate({
        ...(options.out !== undefined ? { out: options.out } : {}),
        ...(options.revision !== undefined ? { revision: options.revision } : {}),
        env,
      });
  writeSkillsReport(report, write);
  return report;
}

function parseEnvelopeError(stdout: string): { code?: string; message?: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const error = (parsed as Record<string, unknown>).error;
  if (!error || typeof error !== "object") return null;
  const record = error as Record<string, unknown>;
  return {
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(typeof record.message === "string" ? { message: record.message } : {}),
  };
}

async function runSkillsInNewProcess(options: {
  env: NodeJS.ProcessEnv;
  out?: string;
  revision?: number;
}): Promise<SkillsUpdateReport> {
  const script = process.argv[1];
  if (!script) {
    throw new CliError(
      "UPDATE_FAILED",
      "Cannot locate the running CLI entrypoint in process.argv[1]; run `arcanedesk-cli update skills` directly"
    );
  }
  const args = [script, "update", "skills", "--json"];
  if (options.out !== undefined) args.push("--out", options.out);
  if (options.revision !== undefined) args.push("--revision", String(options.revision));

  const result = await runCaptured(process.execPath, args, { env: options.env });
  if (result.code !== 0) {
    const childError = parseEnvelopeError(result.stdout);
    throw new CliError(
      childError?.code ?? "UPDATE_FAILED",
      childError?.message ?? `arcanedesk-cli update skills failed with exit code ${result.code}`,
      {
        exitCode: result.code,
        stderr: truncateOutput(result.stderr),
      }
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new CliError("UPDATE_FAILED", "update skills child produced invalid JSON", {
      stdout: truncateOutput(result.stdout),
    });
  }
  const envelope = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  if (envelope.ok !== true || !envelope.data || typeof envelope.data !== "object") {
    const childError = parseEnvelopeError(result.stdout);
    throw new CliError(
      childError?.code ?? "UPDATE_FAILED",
      childError?.message ?? "update skills child returned no data",
      { stderr: truncateOutput(result.stderr) }
    );
  }
  return envelope.data as SkillsUpdateReport;
}

function wrapUpdateError(error: unknown, stages: UpdateStages): CliError {
  const cause = errorToJson(error);
  if (error instanceof CliError) {
    return new CliError(
      error.code,
      error.message,
      { stages, cause },
      error.alternatives !== undefined ? { alternatives: error.alternatives } : {}
    );
  }
  return new CliError("UPDATE_FAILED", messageOf(error), { stages, cause });
}

async function runCheckCommand(command: Command): Promise<void> {
  const data = await buildUpdateCheck({ endpoint: cdpEndpoint(command) });
  emitSuccess({ data });
}

async function runFullUpdate(options: UpdateCommandOptions): Promise<void> {
  const jsonMode = options.json === true;
  const dryRun = options.dryRun === true;
  const revision = parseRevision(options.revision);
  const env = process.env;
  const write: LineWriter = jsonMode ? () => {} : line => process.stdout.write(`${line}\n`);
  const stages: UpdateStages = {
    cli: { status: "pending" },
    skills: { status: "skipped" },
  };

  let plan: CliUpdatePlan;
  try {
    plan = await planCliUpdate(undefined, env);
  } catch (error) {
    stages.cli = { status: "failed", message: messageOf(error) };
    throw wrapUpdateError(error, stages);
  }
  writeCliPlan(plan, write);

  try {
    if (plan.updateAvailable && !dryRun) {
      write(`running: ${describeNpmInstall(plan.to)}`);
      await executeCliUpdate(plan, env);
      write(`verified: arcanedesk-cli --version = ${plan.to}`);
      stages.cli = {
        status: "updated",
        from: plan.from,
        to: plan.to,
        verifiedVersion: plan.to,
      };
    } else {
      stages.cli = {
        status: dryRun && plan.updateAvailable ? "dry-run" : "up-to-date",
        from: plan.from,
        to: plan.to,
      };
      write(
        plan.updateAvailable
          ? "dry-run: CLI install skipped"
          : `arcanedesk-cli ${plan.from} is already current (npm latest ${plan.to})`
      );
    }
  } catch (error) {
    stages.cli = {
      status: "failed",
      from: plan.from,
      to: plan.to,
      message: messageOf(error),
    };
    throw wrapUpdateError(error, stages);
  }

  try {
    if (plan.updateAvailable && !dryRun) {
      write("CLI upgraded; running `arcanedesk-cli update skills` in a fresh process");
      const child = await runSkillsInNewProcess({
        env,
        ...(options.out !== undefined ? { out: options.out } : {}),
        ...(revision !== undefined ? { revision } : {}),
      });
      writeSkillsReport(child, write);
      stages.skills = {
        status: child.updated ? "updated" : "up-to-date",
        revision: child.revision,
        previousRevision: child.previousRevision,
        out: child.out,
      };
    } else {
      const report = await runSkillsUpdate(
        {
          ...(options.out !== undefined ? { out: options.out } : {}),
          ...(revision !== undefined ? { revision } : {}),
          dryRun,
          env,
          ...(dryRun && plan.updateAvailable ? { cliVersion: plan.to } : {}),
        },
        write
      );
      stages.skills = {
        status: dryRun ? "dry-run" : report.updated ? "updated" : "up-to-date",
        revision: report.revision,
        previousRevision: report.previousRevision,
        out: report.out,
      };
    }
  } catch (error) {
    stages.skills = { status: "failed", message: messageOf(error) };
    throw wrapUpdateError(error, stages);
  }

  write(dryRun ? "update dry-run complete: nothing was changed" : "update complete");
  if (jsonMode) emitSuccess({ data: { dryRun, stages } });
}

export function registerUpdateCommands(program: Command, _ctx: MtCommandContext): void {
  const update = program
    .command("update")
    .description("Check for and apply CLI and skills updates")
    .option("--check", "report CLI and skills update status without changing anything")
    .option("--dry-run", "plan the full update without installing or writing skills")
    .option("--json", "emit a JSON envelope")
    .option("--out <dir>", "skills destination for the skills stage")
    .option("--revision <n>", "pin the skills bundle revision for the skills stage")
    .action(async (options: UpdateCommandOptions, command: Command) => {
      if (options.check === true) {
        await runCheckCommand(command);
        return;
      }
      await runFullUpdate(options);
    });

  update
    .command("cli")
    .description("Install an exact arcanedesk-cli version from npm")
    .option("--version <version>", "exact version to install (defaults to npm latest)")
    .option("--dry-run", "show the source, current and target version without installing")
    .option("--json", "emit a JSON envelope")
    .action(async (_options: UpdateCliOptions, command: Command) => {
      const options = command.optsWithGlobals<UpdateCliOptions>();
      const write: LineWriter =
        options.json === true ? () => {} : line => process.stdout.write(`${line}\n`);
      const report = await runCliUpdate(
        {
          ...(options.version !== undefined ? { requestedVersion: options.version } : {}),
          dryRun: options.dryRun === true,
        },
        write
      );
      if (options.json === true) emitSuccess({ data: report });
    });

  update
    .command("skills")
    .description("Download and verify the Arcane CLI skills bundle")
    .option("--out <dir>", "destination directory (defaults to the skills home)")
    .option("--revision <n>", "pin a specific bundle revision")
    .option("--dry-run", "resolve and verify the bundle without writing")
    .option("--json", "emit a JSON envelope")
    .action(async (_options: UpdateSkillsOptions, command: Command) => {
      const options = command.optsWithGlobals<UpdateSkillsOptions>();
      const write: LineWriter =
        options.json === true ? () => {} : line => process.stdout.write(`${line}\n`);
      const revision = parseRevision(options.revision);
      const report = await runSkillsUpdate(
        {
          ...(options.out !== undefined ? { out: options.out } : {}),
          ...(revision !== undefined ? { revision } : {}),
          dryRun: options.dryRun === true,
        },
        write
      );
      if (options.json === true) emitSuccess({ data: report });
    });
}