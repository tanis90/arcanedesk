import { describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import {
  assembleRuntimeImage,
  imageFormat,
  imageSummary,
  imageTargetKind,
  sceneSourceFormat,
  validateDataImagePath,
  validateImageDimensions,
  type LocalImageSource,
} from "./image.js";

function pngBytes(): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([signature, Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), ihdr]);
}

function jpegBytes(): Buffer {
  return Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 255, 217]);
}

function webpBytes(): Buffer {
  const body = Buffer.alloc(12);
  body.write("VP8 ", 0);
  const file = Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from("WEBP"),
    body,
  ]);
  file.writeUInt32LE(file.length - 8, 4);
  return file;
}

function codeOf(run: () => unknown): string {
  try {
    run();
    throw new Error("expected a CliError");
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    return (error as CliError).code;
  }
}

describe("image format detection", () => {
  it("detects PNG, JPEG and WebP bytes and ignores the extension", () => {
    expect(imageFormat(pngBytes())).toEqual({ extension: "png", mimeType: "image/png" });
    expect(imageFormat(jpegBytes())).toEqual({ extension: "jpg", mimeType: "image/jpeg" });
    expect(imageFormat(webpBytes())).toEqual({ extension: "webp", mimeType: "image/webp" });
  });

  it("rejects unknown or truncated magic bytes", () => {
    expect(codeOf(() => imageFormat(Buffer.from("hello")))).toBe("INPUT_INVALID");
    expect(codeOf(() => imageFormat(Buffer.from([137, 80, 78, 71])))).toBe("INPUT_INVALID");
    try {
      imageFormat(Buffer.from("hello"));
    } catch (error) {
      expect((error as CliError).details).toMatchObject({ reason: "IMAGE_FORMAT_INVALID" });
    }
  });
});

describe("data image path validation", () => {
  it("accepts Data-relative paths and bare HTTPS URLs", () => {
    expect(validateDataImagePath("arcanedesk/assets/abc.png")).toBe(
      "arcanedesk/assets/abc.png"
    );
    expect(validateDataImagePath("https://cdn.example/a/b.webp")).toBe(
      "https://cdn.example/a/b.webp"
    );
  });

  it("rejects absolute, traversal, query and credential inputs", () => {
    for (const value of [
      "/arcanedesk/assets/a.png",
      "arcanedesk/assets/../a.png",
      "arcanedesk/assets/a.png?x=1",
      "arcanedesk/assets/a.gif",
      "https://cdn.example/a.png?x=1",
      "http://cdn.example/a.png",
      "https://user:pass@cdn.example/a.png",
      "arcanedesk\\assets\\a.png",
    ]) {
      expect(codeOf(() => validateDataImagePath(value))).toBe("INPUT_INVALID");
    }
  });
});

describe("scene source format", () => {
  it("maps extensions to formats", () => {
    expect(sceneSourceFormat("a.json")).toBe("foundry-json");
    expect(sceneSourceFormat("a.dd2vtt")).toBe("uvtt");
    expect(sceneSourceFormat("a.UVTT")).toBe("uvtt");
    expect(sceneSourceFormat("a.df2vtt")).toBe("uvtt");
    expect(sceneSourceFormat("a.PNG")).toBe("image");
    expect(sceneSourceFormat("a.jpeg")).toBe("image");
    expect(codeOf(() => sceneSourceFormat("a.txt"))).toBe("INPUT_INVALID");
  });
});

describe("dimensions and runtime assembly", () => {
  const source: LocalImageSource = {
    filename: "icon.png",
    size: 24,
    sha256: "a".repeat(64),
    extension: "png",
    mimeType: "image/png",
    bytes: Buffer.from("bytes"),
  };

  it("validates positive integer dimensions and the defensive limit", () => {
    expect(validateImageDimensions({ width: 8, height: 8 })).toEqual({
      width: 8,
      height: 8,
    });
    expect(codeOf(() => validateImageDimensions({ width: 0, height: 8 }))).toBe(
      "IMAGE_DECODE_FAILED"
    );
    expect(codeOf(() => validateImageDimensions({ width: 1.5, height: 8 }))).toBe(
      "IMAGE_DECODE_FAILED"
    );
    try {
      validateImageDimensions({ width: 20000, height: 8 });
    } catch (error) {
      expect((error as CliError).code).toBe("INPUT_INVALID");
      expect((error as CliError).details).toMatchObject({
        reason: "IMAGE_DIMENSIONS_INVALID",
      });
    }
  });

  it("assembles the runtime image without imageHash or backgroundHash", () => {
    const assembled = assembleRuntimeImage(source, { width: 8, height: 8 }, true);
    expect(assembled.image).toEqual({
      dataPath: `arcanedesk/assets/${"a".repeat(64)}.png`,
      syncPlacedTokens: true,
      upload: {
        base64: source.bytes.toString("base64"),
        hash: source.sha256,
        mimeType: "image/png",
        extension: "png",
      },
    });
    expect(Object.keys(assembled.image)).not.toContain("imageHash");
    expect(Object.keys(assembled.image)).not.toContain("backgroundHash");
    expect(assembled.summary).toEqual({
      filename: "icon.png",
      size: 24,
      sha256: source.sha256,
      mimeType: "image/png",
      extension: "png",
      width: 8,
      height: 8,
    });
  });

  it("omits syncPlacedTokens when not provided and summarizes dimensions", () => {
    const assembled = assembleRuntimeImage(source, { width: 2, height: 3 });
    expect(Object.keys(assembled.image)).not.toContain("syncPlacedTokens");
    expect(imageSummary(source, { width: 2, height: 3 })).toMatchObject({
      width: 2,
      height: 3,
    });
  });

  it("derives image target kinds from UUID shapes", () => {
    expect(imageTargetKind("Actor.actor-1")).toBe("Actor");
    expect(imageTargetKind("Item.item-1")).toBe("Item");
    expect(imageTargetKind("Actor.actor-1.Item.item-1")).toBe("Item");
    expect(
      imageTargetKind("JournalEntry.journal-1.JournalEntryPage.page-image-1")
    ).toBe("JournalEntryPage");
    expect(imageTargetKind("unknown")).toBeNull();
  });
});