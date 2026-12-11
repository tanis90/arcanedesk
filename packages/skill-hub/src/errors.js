export class SkillHubError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "SkillHubError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function errorToJson(error) {
  if (error instanceof SkillHubError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  }
  if (error instanceof Error) {
    return { code: "ERR_UNEXPECTED", message: error.message };
  }
  return { code: "ERR_UNEXPECTED", message: String(error) };
}