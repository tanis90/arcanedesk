#!/usr/bin/env node

import { installSkills } from "./install.js";
import { errorToJson } from "./errors.js";
import { operations } from "./operations.js";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

const USAGE = `Usage: arcane-skill-hub install --out <agent-skills-dir> [--dry-run] [--yes] [--update]

Install or update the Arcane FVTT setup and router skills.

Options:
  --out <dir>  Required. Agent skills directory that will contain both skill folders.
  --dry-run    Validate and print the install plan without writing.
  --yes        Apply pending changes (otherwise only print the plan).
  --update     Replace directories previously installed by this command.
  -h, --help   Show this help.
  -V, --version  Show the installed version.
`;

function usageError(message) {
  process.stderr.write(`error: ${message}\n\n${USAGE}`);
  process.exitCode = 2;
}

async function readVersion() {
  const bytes = await operations.readFile(join(PACKAGE_ROOT, "package.json"));
  return JSON.parse(bytes.toString("utf8")).version;
}

function parseInstallArgs(args) {
  let out;
  let dryRun = false;
  let yes = false;
  let update = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--dry-run") {
      dryRun = true;
    } else if (argument === "--yes") {
      yes = true;
    } else if (argument === "--update") {
      update = true;
    } else if (argument === "-h" || argument === "--help") {
      process.stdout.write(USAGE);
      return undefined;
    } else if (argument === "--out") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        usageError("option '--out <dir>' argument missing");
        return undefined;
      }
      out = value;
      index += 1;
    } else if (argument.startsWith("--out=")) {
      out = argument.slice("--out=".length);
    } else if (argument.startsWith("-")) {
      usageError(`unknown option '${argument}'`);
      return undefined;
    } else {
      usageError(`unexpected argument '${argument}'`);
      return undefined;
    }
  }

  if (out === undefined) {
    usageError("required option '--out <dir>' not specified");
    return undefined;
  }
  return { out, dryRun, yes, update };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === "-h" || command === "--help") {
    process.stdout.write(USAGE);
    return;
  }
  if (command === "-V" || command === "--version") {
    process.stdout.write(`${await readVersion()}\n`);
    return;
  }
  if (command !== "install") {
    usageError(`unknown command '${command}'`);
    return;
  }

  const options = parseInstallArgs(args);
  if (options === undefined) return;

  const data = await installSkills(options);
  process.stdout.write(`${JSON.stringify({ ok: true, data }, null, 2)}\n`);
}

main().catch(error => {
  process.stdout.write(
    `${JSON.stringify({ ok: false, error: errorToJson(error) }, null, 2)}\n`
  );
  process.exitCode = 1;
});