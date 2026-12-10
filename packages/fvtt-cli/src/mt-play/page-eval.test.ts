import { describe, expect, it } from "vitest";
import { redactCredentials } from "./page-eval.js";

describe("page-eval credential redaction", () => {
  it("redacts credential-like keys recursively", () => {
    expect(
      redactCredentials({
        accessToken: "a",
        nested: {
          access_token: "b",
          refreshToken: "c",
          refresh_token: "d",
          token: "e",
          password: "f",
          Authorization: "g",
          secret: "h",
          keep: "visible",
        },
        list: [{ password: "i", nested: { secret: "j" } }],
      })
    ).toEqual({
      accessToken: "[REDACTED]",
      nested: {
        access_token: "[REDACTED]",
        refreshToken: "[REDACTED]",
        refresh_token: "[REDACTED]",
        token: "[REDACTED]",
        password: "[REDACTED]",
        Authorization: "[REDACTED]",
        secret: "[REDACTED]",
        keep: "visible",
      },
      list: [{ password: "[REDACTED]", nested: { secret: "[REDACTED]" } }],
    });
  });

  it("preserves non-credential values", () => {
    expect(redactCredentials({ value: 1, ok: true, text: "hello" })).toEqual({
      value: 1,
      ok: true,
      text: "hello",
    });
  });
});