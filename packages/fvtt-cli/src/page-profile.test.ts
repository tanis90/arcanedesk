import { afterEach, describe, expect, it, vi } from "vitest";
import { CliError } from "./errors.js";
import {
  classifyUrl,
  loadProfileOverrides,
  parseProfileFlag,
  PROFILE_OVERRIDES_ENV,
  urlDigest,
} from "./page-profile.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("classifyUrl", () => {
  it.each([
    "https://map.criticalrole.top",
    "https://arcanemap.ssskill.cn",
    "https://arcanemap.com",
    "https://arcanemap.cn",
  ])("treats trusted origin %s as mtcompat", origin => {
    const classified = classifyUrl(`${origin}/user-files/compat/play.html`);
    expect(classified.profile).toBe("mtcompat");
    expect(classified.page).toBe("play");
    expect(classified.trusted).toBe(true);
  });

  it("recognizes a branch compat directory", () => {
    expect(classifyUrl("https://arcanemap.cn/user-files/compat-beta/play.html").page)
      .toBe("play");
  });

  it("reads the campaign id from play pages only", () => {
    expect(
      classifyUrl("https://arcanemap.com/user-files/compat/play.html?campaign=camp-1#x")
        .campaignId
    ).toBe("camp-1");
    expect(
      classifyUrl("https://arcanemap.com/user-files/compat/play.html")
        .campaignId
    ).toBeNull();
    expect(
      classifyUrl("https://arcanemap.com/user-files/compat/lobby.html?campaign=camp-1")
        .campaignId
    ).toBeNull();
  });

  it("ignores query and hash for path classification", () => {
    expect(classifyUrl("https://arcanemap.com/user-files/compat/lobby.html?x=1").page)
      .toBe("lobby");
    expect(classifyUrl("https://arcanemap.com/auth/realms/arcane").page).toBe("auth");
    expect(classifyUrl("https://arcanemap.com/user-files/compat/play.html#frag").page)
      .toBe("play");
  });

  it("treats the same path on an untrusted origin as foundry", () => {
    const classified = classifyUrl("https://evil.example/user-files/compat/play.html");
    expect(classified.profile).toBe("foundry");
    expect(classified.page).toBe("other");
    expect(classified.trusted).toBe(false);
  });

  it("classifies foundry game and join pages", () => {
    expect(classifyUrl("https://foundry.example/game").page).toBe("game");
    expect(classifyUrl("https://foundry.example/game/").page).toBe("game");
    expect(classifyUrl("https://foundry.example/join").page).toBe("join");
    expect(classifyUrl("https://foundry.example/").page).toBe("other");
  });

  it("applies profile overrides by URL prefix", () => {
    const overrides = { "http://127.0.0.1:9999/": "mtcompat" };
    const classified = classifyUrl(
      "http://127.0.0.1:9999/user-files/compat/play.html",
      overrides
    );
    expect(classified.profile).toBe("mtcompat");
    expect(classified.page).toBe("play");
    expect(classified.trusted).toBe(true);

    const other = classifyUrl("http://127.0.0.1:9999/anything", overrides);
    expect(other.profile).toBe("mtcompat");
    expect(other.page).toBe("other");
  });

  it("lets an override downgrade a trusted origin to foundry", () => {
    const classified = classifyUrl("https://arcanemap.com/user-files/compat/play.html", {
      "https://arcanemap.com/": "foundry",
    });
    expect(classified.profile).toBe("foundry");
    expect(classified.trusted).toBe(false);
  });

  it("treats non-http urls as profile null and page other", () => {
    for (const url of ["file:///home/me/x.html", "chrome://newtab", "not a url", ""]) {
      const classified = classifyUrl(url);
      expect(classified.profile).toBeNull();
      expect(classified.page).toBe("other");
      expect(classified.trusted).toBe(false);
    }
  });
});

describe("loadProfileOverrides", () => {
  it("returns an empty object when the variable is absent", () => {
    expect(loadProfileOverrides({})).toEqual({});
  });

  it("returns an empty object for invalid JSON", () => {
    expect(loadProfileOverrides({ [PROFILE_OVERRIDES_ENV]: "{" })).toEqual({});
  });

  it("returns an empty object for non-object JSON", () => {
    expect(loadProfileOverrides({ [PROFILE_OVERRIDES_ENV]: "[]" })).toEqual({});
    expect(loadProfileOverrides({ [PROFILE_OVERRIDES_ENV]: '"x"' })).toEqual({});
  });

  it("keeps string profile values", () => {
    expect(
      loadProfileOverrides({
        [PROFILE_OVERRIDES_ENV]: JSON.stringify({
          "http://127.0.0.1:1/": "mtcompat",
          "http://127.0.0.1:2/": "foundry",
        }),
      })
    ).toEqual({
      "http://127.0.0.1:1/": "mtcompat",
      "http://127.0.0.1:2/": "foundry",
    });
  });

  it("reads the process environment by default", () => {
    vi.stubEnv(PROFILE_OVERRIDES_ENV, JSON.stringify({ "http://x/": "mtcompat" }));
    expect(loadProfileOverrides()).toEqual({ "http://x/": "mtcompat" });
  });
});

describe("parseProfileFlag", () => {
  it("defaults to auto", () => {
    expect(parseProfileFlag(undefined)).toBe("auto");
    expect(parseProfileFlag("")).toBe("auto");
  });

  it("accepts the three profiles", () => {
    expect(parseProfileFlag("auto")).toBe("auto");
    expect(parseProfileFlag("foundry")).toBe("foundry");
    expect(parseProfileFlag("mtcompat")).toBe("mtcompat");
  });

  it("rejects any other value with INPUT_INVALID", () => {
    expect(() => parseProfileFlag("bogus")).toThrowError(CliError);
    try {
      parseProfileFlag("bogus");
    } catch (error) {
      expect((error as CliError).code).toBe("INPUT_INVALID");
    }
  });
});

describe("urlDigest", () => {
  it("includes the campaign for play pages", () => {
    expect(
      urlDigest("https://arcanemap.com/user-files/compat/play.html?campaign=abc")
    ).toBe("sha256:06e4a3c16136648560b0061c28144d6195dbe0ef182225e6654f45d17beaada0");
  });

  it("omits the campaign when absent", () => {
    expect(urlDigest("https://arcanemap.com/user-files/compat/play.html"))
      .toBe("sha256:00e5a654208523bfe7a9b14508d6e151cc842ae624a7a49bb2ff9c29f61b9f95");
  });

  it("ignores the campaign on lobby pages", () => {
    expect(
      urlDigest("https://arcanemap.cn/user-files/compat/lobby.html?campaign=abc")
    ).toBe("sha256:3954212415497d4e34a4dd43f52b37f212d30a1661d61a075e4dba8f7b2ee465");
  });
});