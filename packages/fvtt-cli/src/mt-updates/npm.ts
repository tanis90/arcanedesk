import { CliError } from "../errors.js";
import { compareSemver } from "../mt-skills/bundle.js";
import { runCaptured, truncateOutput } from "./process.js";

export const CLI_PACKAGE_NAME = "@arcanedesk-cli/cli";
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const NPM_REGISTRY_ENV = "ARCANE_FVTT_NPM_REGISTRY";
export const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

const REGISTRY_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface NpmLatestFailure {
  code: "NOT_PUBLISHED" | "REGISTRY_UNAVAILABLE" | "REGISTRY_RESPONSE_INVALID";
  reason: string;
}

export interface NpmLatestLookup {
  registry: string;
  latestVersion: string | null;
  failure?: NpmLatestFailure;
}

export interface NpmRegistryOptions {
  env?: Record<string, string | undefined>;
}

export function resolveNpmRegistry(env: Record<string, string | undefined> = process.env): string {
  const override = env[NPM_REGISTRY_ENV]?.trim();
  const value = override && override.length > 0 ? override : DEFAULT_NPM_REGISTRY;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliError("INPUT_INVALID", `${NPM_REGISTRY_ENV} is not a valid URL: ${value}`, {
      value,
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CliError("INPUT_INVALID", `${NPM_REGISTRY_ENV} must use http(s): ${value}`, {
      value,
    });
  }
  if (parsed.protocol === "http:" && !LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    throw new CliError(
      "INPUT_INVALID",
      `${NPM_REGISTRY_ENV} must use HTTPS; HTTP is allowed only on loopback`,
      { value, hostname: parsed.hostname }
    );
  }
  return value.replace(/\/+$/, "");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function npmPackageUrl(registry: string): string {
  return `${registry}/${CLI_PACKAGE_NAME.replace("/", "%2f")}/latest`;
}

export async function fetchNpmLatestVersion(
  options: NpmRegistryOptions = {}
): Promise<NpmLatestLookup> {
  const env = options.env ?? process.env;
  const registry = resolveNpmRegistry(env);
  const url = npmPackageUrl(registry);

  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
  } catch (error) {
    return {
      registry,
      latestVersion: null,
      failure: {
        code: "REGISTRY_UNAVAILABLE",
        reason: `Cannot reach the npm registry: ${errorMessage(error)}`,
      },
    };
  }

  if (response.status === 404) {
    return {
      registry,
      latestVersion: null,
      failure: {
        code: "NOT_PUBLISHED",
        reason: `${CLI_PACKAGE_NAME} is not published on npm yet (HTTP 404 from ${registry})`,
      },
    };
  }
  if (!response.ok) {
    return {
      registry,
      latestVersion: null,
      failure: {
        code: "REGISTRY_UNAVAILABLE",
        reason: `npm registry responded with HTTP ${response.status}`,
      },
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    return {
      registry,
      latestVersion: null,
      failure: {
        code: "REGISTRY_RESPONSE_INVALID",
        reason: `npm registry response is not valid JSON: ${errorMessage(error)}`,
      },
    };
  }
  const version =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).version
      : undefined;
  if (typeof version !== "string" || !EXACT_VERSION_PATTERN.test(version)) {
    return {
      registry,
      latestVersion: null,
      failure: {
        code: "REGISTRY_RESPONSE_INVALID",
        reason: `npm registry returned an invalid latest version: ${JSON.stringify(version)}`,
      },
    };
  }
  return { registry, latestVersion: version };
}

export function npmLookupError(lookup: NpmLatestLookup): CliError {
  const failure = lookup.failure;
  const code = failure?.code === "NOT_PUBLISHED" ? "CAPABILITY_UNAVAILABLE" : "REGISTRY_UNAVAILABLE";
  return new CliError(code, failure?.reason ?? "Cannot resolve the latest npm version", {
    package: CLI_PACKAGE_NAME,
    registry: lookup.registry,
  });
}

export function isNewerVersion(candidate: string, current: string): boolean {
  if (candidate === current) return false;
  if (EXACT_VERSION_PATTERN.test(candidate) && EXACT_VERSION_PATTERN.test(current)) {
    return compareSemver(candidate, current) > 0;
  }
  return true;
}

export function assertExactVersion(value: string, label: string): string {
  const version = value.trim();
  if (!EXACT_VERSION_PATTERN.test(version)) {
    throw new CliError("INPUT_INVALID", `${label} must be an exact three-part version; got ${value}`, {
      value,
    });
  }
  return version;
}

export function npmInstallArgs(version: string): string[] {
  return ["install", "-g", `${CLI_PACKAGE_NAME}@${assertExactVersion(version, "--version")}`];
}

export function describeNpmInstall(version: string): string {
  return `npm ${npmInstallArgs(version).join(" ")}`;
}

function commandInvocation(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv
): { file: string; args: string[] } {
  if (process.platform === "win32") {
    const comspec = env.ComSpec ?? env.COMSPEC ?? "cmd.exe";
    return { file: comspec, args: ["/d", "/s", "/c", command, ...args] };
  }
  return { file: command, args };
}

export interface InstallCliOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export async function installCliVersion(
  version: string,
  options: InstallCliOptions = {}
): Promise<{ command: string; args: string[] }> {
  const env = options.env ?? process.env;
  const args = npmInstallArgs(version);
  const invocation = commandInvocation("npm", args, env);
  const result = await runCaptured(invocation.file, invocation.args, {
    env,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (result.code !== 0) {
    throw new CliError(
      "CLI_INSTALL_FAILED",
      `npm install failed with ${result.code === null ? "an execution error" : `exit code ${result.code}`}`,
      {
        command: describeNpmInstall(version),
        exitCode: result.code,
        stderr: truncateOutput(result.stderr),
        ...(result.error !== undefined ? { cause: result.error } : {}),
      }
    );
  }
  return { command: "npm", args };
}

export async function verifyInstalledCli(
  version: string,
  options: InstallCliOptions = {}
): Promise<string> {
  const env = options.env ?? process.env;
  const invocation = commandInvocation("arcanedesk-cli", ["--version"], env);
  const result = await runCaptured(invocation.file, invocation.args, {
    env,
    timeoutMs: 60_000,
  });
  if (result.code !== 0) {
    throw new CliError(
      "CLI_VERIFY_FAILED",
      `arcanedesk-cli --version failed with ${result.code === null ? "an execution error" : `exit code ${result.code}`}`,
      {
        exitCode: result.code,
        stderr: truncateOutput(result.stderr),
        ...(result.error !== undefined ? { cause: result.error } : {}),
      }
    );
  }
  const firstLine = result.stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0);
  const match = firstLine === undefined ? null : /^v?(\d+\.\d+\.\d+)$/.exec(firstLine);
  if (!match) {
    throw new CliError("CLI_VERIFY_FAILED", "arcanedesk-cli --version did not print a version", {
      stdout: truncateOutput(result.stdout),
      stderr: truncateOutput(result.stderr),
    });
  }
  const installedVersion = match[1]!;
  if (installedVersion !== version) {
    throw new CliError(
      "VERSION_MISMATCH",
      `arcanedesk-cli --version reported ${installedVersion}; expected ${version}`,
      { expected: version, actual: installedVersion }
    );
  }
  return installedVersion;
}