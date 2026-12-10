import { describe, expect, it } from "vitest";
import { CliError } from "./errors.js";
import {
  isWriteRuntimeAction,
  normalizeRuntimeReceipt,
  parseRuntimeErrorDescription,
} from "./page-runtime.js";

describe("page runtime error descriptions", () => {
  it("parses CODE-prefixed runtime errors and strips stack frames", () => {
    expect(
      parseRuntimeErrorDescription(
        "Error: INPUT_INVALID: boom\n    at <fake-page>"
      )
    ).toEqual({ code: "INPUT_INVALID", message: "boom" });
  });

  it("parses typed errors without an Error prefix", () => {
    expect(
      parseRuntimeErrorDescription("TypeError: RULESET_REQUIRED: missing ruleset")
    ).toEqual({ code: "RULESET_REQUIRED", message: "missing ruleset" });
  });

  it("returns null for errors without a CODE prefix", () => {
    expect(
      parseRuntimeErrorDescription("TypeError: Cannot read properties of null")
    ).toBeNull();
    expect(parseRuntimeErrorDescription(undefined)).toBeNull();
  });
});

describe("runtime receipt normalization", () => {
  it("passes completed receipts through", () => {
    const receipt = { status: "completed", steps: [] };
    expect(normalizeRuntimeReceipt(receipt, "actorEdit")).toBe(receipt);
  });

  it("maps rejected receipts to a CliError with the receipt code", () => {
    try {
      normalizeRuntimeReceipt(
        { status: "rejected", code: "READ_REF_STALE", message: "changed" },
        "actorEdit"
      );
      throw new Error("expected normalizeRuntimeReceipt to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe("READ_REF_STALE");
      expect((error as CliError).message).toBe("changed");
      expect((error as CliError).details).toEqual({
        code: "READ_REF_STALE",
        message: "changed",
      });
      expect((error as CliError).retry).toBeUndefined();
    }
  });

  it("defaults partial receipts to PARTIAL_WRITE with retry false", () => {
    try {
      normalizeRuntimeReceipt({ status: "partial", steps: [] }, "sceneApply");
      throw new Error("expected normalizeRuntimeReceipt to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe("PARTIAL_WRITE");
      expect((error as CliError).retry).toBe(false);
    }
  });

  it("defaults indeterminate receipts to JOB_INDETERMINATE with retry false", () => {
    try {
      normalizeRuntimeReceipt({ status: "indeterminate" }, "pageEval");
      throw new Error("expected normalizeRuntimeReceipt to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe("JOB_INDETERMINATE");
      expect((error as CliError).retry).toBe(false);
    }
  });
});

describe("write action classification", () => {
  it("classifies reads and writes", () => {
    expect(isWriteRuntimeAction("worldInfo")).toBe(false);
    expect(isWriteRuntimeAction("staticContext")).toBe(false);
    expect(isWriteRuntimeAction("pageEval")).toBe(true);
    expect(isWriteRuntimeAction("actorEdit")).toBe(true);
    expect(isWriteRuntimeAction("executeAction")).toBe(true);
  });
});