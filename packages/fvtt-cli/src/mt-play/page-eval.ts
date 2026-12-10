import { readFile } from "node:fs/promises";
import { CliError } from "../errors.js";

const CREDENTIAL_KEY =
  /^(accessToken|access_token|refreshToken|refresh_token|token|password|authorization|secret)$/i;

export function redactCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactCredentials);
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    output[key] = CREDENTIAL_KEY.test(key) ? "[REDACTED]" : redactCredentials(nested);
  }
  return output;
}

export async function readPageEvalScript(input: string | undefined): Promise<string> {
  if (typeof input !== "string" || !input.startsWith("@")) {
    throw new CliError(
      "INPUT_INVALID",
      "--script must be @file.js or @- so the script is not exposed in process arguments"
    );
  }

  if (input === "@-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  try {
    return await readFile(input.slice(1), "utf8");
  } catch (error) {
    throw new CliError("INPUT_INVALID", "Cannot read the --script file", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}