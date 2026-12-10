import { CliError } from "../errors.js";

export function parseIntegerRange(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number
): number | undefined {
  if (value === undefined) return undefined;
  const parsed =
    typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new CliError(
      "INPUT_INVALID",
      `${name} must be an integer between ${minimum} and ${maximum}`,
      { value }
    );
  }
  return parsed;
}

export function parsePackLimit(value: unknown): number | undefined {
  return parseIntegerRange(value, "--limit", 1, 50);
}

export function parseCampaignLimit(value: unknown): number | undefined {
  return parseIntegerRange(value, "--limit", 1, 100);
}

export function parseCampaignRefLimit(value: unknown): number | undefined {
  return parseIntegerRange(value, "--limit", 1, 50);
}

export function parseCsvList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return [...new Set(value.map(item => String(item).trim()).filter(Boolean))];
  }
  if (typeof value !== "string") return [];
  return [
    ...new Set(
      value
        .split(",")
        .map(entry => entry.trim())
        .filter(Boolean)
    ),
  ];
}

export function requireStringOption(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CliError("INPUT_INVALID", `${name} is required`);
  }
  return value.trim();
}