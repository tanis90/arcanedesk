import { CliError } from "../errors.js";

export const SKILL_FETCH_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function assertSkillUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError("INPUT_INVALID", `Skills URL is not a valid URL: ${url}`, { url });
  }
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && LOOPBACK_HOSTNAMES.has(parsed.hostname)) return parsed;
  throw new CliError(
    "INPUT_INVALID",
    "Skills URL must use HTTPS; HTTP is allowed only on loopback",
    { url, hostname: parsed.hostname }
  );
}

function fetchFailure(url: string, error: unknown): CliError {
  const detail =
    error instanceof Error
      ? { name: error.name, message: error.message }
      : { message: String(error) };
  return new CliError("SKILL_FETCH_FAILED", `Cannot fetch ${url}`, { url, cause: detail });
}

function tooLarge(url: string, maxBytes: number): CliError {
  return new CliError("SKILL_BUNDLE_INVALID", `Skills object exceeds the ${maxBytes} byte limit`, {
    url,
    limit: maxBytes,
  });
}

export async function fetchBytes(url: string, maxBytes: number): Promise<Buffer> {
  assertSkillUrl(url);

  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(SKILL_FETCH_TIMEOUT_MS),
      headers: { "accept-encoding": "identity" },
    });
  } catch (error) {
    throw fetchFailure(url, error);
  }

  if (!response.ok) {
    throw new CliError("SKILL_FETCH_FAILED", `Cannot fetch ${url}: HTTP ${response.status}`, {
      url,
      status: response.status,
    });
  }

  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw tooLarge(url, maxBytes);
  }

  if (!response.body) {
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > maxBytes) throw tooLarge(url, maxBytes);
    return body;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge(url, maxBytes);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw fetchFailure(url, error);
  }

  return Buffer.concat(chunks);
}

export async function fetchText(url: string, maxBytes: number): Promise<string> {
  return (await fetchBytes(url, maxBytes)).toString("utf8");
}