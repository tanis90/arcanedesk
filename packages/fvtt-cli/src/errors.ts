export interface CliErrorOptions {
  retry?: false;
  alternatives?: string[];
}

export class CliError extends Error {
  readonly code: string;
  readonly details?: unknown;
  readonly retry?: false;
  readonly alternatives?: string[];

  constructor(code: string, message: string, details?: unknown, options: CliErrorOptions = {}) {
    super(message);
    this.name = "CliError";
    this.code = code;
    if (details !== undefined) this.details = details;
    if (options.retry !== undefined) this.retry = options.retry;
    if (options.alternatives !== undefined) this.alternatives = options.alternatives;
  }
}

export function errorToJson(error: unknown): {
  code: string;
  message: string;
  details?: unknown;
  retry?: false;
  alternatives?: string[];
} {
  if (error instanceof CliError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
      ...(error.retry !== undefined ? { retry: error.retry } : {}),
      ...(error.alternatives !== undefined ? { alternatives: error.alternatives } : {}),
    };
  }

  if (error instanceof Error) {
    return {
      code: "ERR_UNEXPECTED",
      message: error.message,
      ...(error.stack ? { details: { stack: error.stack } } : {}),
    };
  }

  return {
    code: "ERR_UNEXPECTED",
    message: String(error),
  };
}
