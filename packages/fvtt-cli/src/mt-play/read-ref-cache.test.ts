import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import { normalizeSdkReadState } from "../mt-commands/foundry.js";
import {
  invalidateInPageReadRefs,
  normalizeLoopbackOrigin,
  READ_REF_CACHE_KEY,
  READ_REF_CACHE_LIMIT,
  resolveInPageReadRef,
  runWriteWithReadRefSync,
  stashReadRef,
  targetUuidReadRefIdentity,
  validateReadStateObject,
  type InPageRuntime,
} from "./read-ref-cache.js";

function createVmRuntime(): {
  runtime: InPageRuntime;
  globals: Record<string, any>;
} {
  const globals: Record<string, any> = {};
  globals.globalThis = globals;
  const context = vm.createContext(globals);
  const runtime: InPageRuntime = {
    async callRuntime(functionDeclaration, args) {
      const fn = vm.runInContext(`(${functionDeclaration})`, context) as (
        ...values: unknown[]
      ) => unknown;
      const resolvedArgs = args.map(entry =>
        entry.value === undefined ? undefined : JSON.parse(JSON.stringify(entry.value))
      );
      return fn(...resolvedArgs);
    },
  };
  return { runtime, globals };
}

async function expectCliError(
  promise: Promise<unknown>,
  code: string
): Promise<CliError> {
  try {
    await promise;
    throw new Error(`Expected CliError(${code}), got resolution`);
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).code).toBe(code);
    return error as CliError;
  }
}

describe("read-ref-cache", () => {
  describe("stashReadRef (Bug 1)", () => {
    it("stashes entries up to READ_REF_CACHE_LIMIT and returns a readRef token", async () => {
      const { runtime, globals } = createVmRuntime();
      const first = await stashReadRef(runtime, {
        actorUuid: "Actor.a0",
        world: { origin: "http://localhost:30000", id: "world-1" },
        fields: { name: "Zero" },
      });
      expect(first).toMatch(/^rr-[0-9a-f]{12}$/);

      for (let index = 1; index <= READ_REF_CACHE_LIMIT; index += 1) {
        const ref = await stashReadRef(runtime, {
          actorUuid: `Actor.a${index}`,
          world: { origin: "http://localhost:30000", id: "world-1" },
          fields: { name: `Actor ${index}` },
        });
        expect(ref).toMatch(/^rr-[0-9a-f]{12}$/);
      }

      expect(globals[READ_REF_CACHE_KEY]).toHaveLength(READ_REF_CACHE_LIMIT);
      await expectCliError(
        resolveInPageReadRef(runtime, first, { actorUuid: "Actor.a0" }),
        "READ_REF_INVALID"
      );
    });

    it("returns undefined instead of a fake rr-xxxx token when in-page stashing returns false or throws", async () => {
      const returningFalse: InPageRuntime = {
        async callRuntime() {
          return false;
        },
      };
      expect(
        await stashReadRef(returningFalse, {
          actorUuid: "Actor.a1",
          world: { origin: "http://localhost:30000", id: "w1" },
          fields: { name: "Hero" },
        })
      ).toBeUndefined();

      const throwingRuntime: InPageRuntime = {
        async callRuntime() {
          throw new CliError("ERR_CDP_DISCONNECTED", "socket closed");
        },
      };
      expect(
        await stashReadRef(throwingRuntime, {
          actorUuid: "Actor.a1",
          world: { origin: "http://localhost:30000", id: "w1" },
          fields: { name: "Hero" },
        })
      ).toBeUndefined();

      // In-page exception caught inside STASH_READ_REF_FUNCTION (returns false) -> undefined.
      const { runtime, globals } = createVmRuntime();
      Object.defineProperty(globals, READ_REF_CACHE_KEY, {
        configurable: true,
        get() {
          return [];
        },
        set() {
          throw new Error("frozen globalThis");
        },
      });
      expect(
        await stashReadRef(runtime, {
          actorUuid: "Actor.a1",
          world: { origin: "http://localhost:30000", id: "w1" },
          fields: { name: "Hero" },
        })
      ).toBeUndefined();

      // Non-runtime object without callRuntime also degrades gracefully to undefined.
      expect(
        await stashReadRef(
          {},
          {
            actorUuid: "Actor.a1",
            world: { origin: "http://localhost:30000", id: "w1" },
            fields: { name: "Hero" },
          }
        )
      ).toBeUndefined();
    });
  });

  describe("world scoping and loopback normalization (Bug 2)", () => {
    it("normalizes localhost, 127.0.0.1 and [::1] origins consistently", () => {
      expect(normalizeLoopbackOrigin("http://localhost:30000")).toBe("http://127.0.0.1:30000");
      expect(normalizeLoopbackOrigin("HTTP://127.0.0.1:30000")).toBe("http://127.0.0.1:30000");
      expect(normalizeLoopbackOrigin("http://[::1]:30000")).toBe("http://127.0.0.1:30000");
      expect(normalizeLoopbackOrigin("https://localhost:30002")).toBe("https://127.0.0.1:30002");
      expect(normalizeLoopbackOrigin("https://arcanemap.com")).toBe("https://arcanemap.com");
    });

    it("scopes implicit lookup to the active world and validates explicit --read-ref world", async () => {
      const { runtime } = createVmRuntime();
      const refWorldA = await stashReadRef(runtime, {
        actorUuid: "Actor.a1",
        world: { origin: "http://localhost:30000", id: "world-a" },
        fields: { name: "Hero in A" },
      });
      const refWorldB = await stashReadRef(runtime, {
        actorUuid: "Actor.a1",
        world: { origin: "http://127.0.0.1:30000", id: "world-b" },
        fields: { name: "Hero in B" },
      });
      const refPortOther = await stashReadRef(runtime, {
        actorUuid: "Actor.a1",
        world: { origin: "http://localhost:30001", id: "world-a" },
        fields: { name: "Hero on 30001" },
      });
      expect(refWorldA).toBeDefined();
      expect(refWorldB).toBeDefined();
      expect(refPortOther).toBeDefined();

      // Implicit lookup for world-a on 127.0.0.1/[::1]:30000 skips world-b and port 30001,
      // matching refWorldA (stashed under http://localhost:30000).
      const resolvedA = await resolveInPageReadRef(runtime, undefined, {
        actorUuid: "Actor.a1",
        world: { origin: "http://[::1]:30000", id: "world-a" },
      });
      expect(resolvedA.fields.name).toBe("Hero in A");

      // Implicit lookup for an uncached world-c never leaks world-a or world-b entries.
      await expectCliError(
        resolveInPageReadRef(runtime, undefined, {
          actorUuid: "Actor.a1",
          world: { origin: "http://127.0.0.1:30000", id: "world-c" },
        }),
        "INPUT_INVALID"
      );

      // Explicit --read-ref from world-b or port 30001 fails with WORLD_CHANGED on world-a:30000.
      await expectCliError(
        resolveInPageReadRef(runtime, refWorldB, {
          actorUuid: "Actor.a1",
          world: { origin: "http://127.0.0.1:30000", id: "world-a" },
        }),
        "WORLD_CHANGED"
      );
      await expectCliError(
        resolveInPageReadRef(runtime, refPortOther, {
          actorUuid: "Actor.a1",
          world: { origin: "http://127.0.0.1:30000", id: "world-a" },
        }),
        "WORLD_CHANGED"
      );

      // Explicit --read-ref with matching loopback alias succeeds.
      const explicitA = await resolveInPageReadRef(runtime, refWorldA, {
        actorUuid: "Actor.a1",
        world: { origin: "http://127.0.0.1:30000", id: "world-a" },
      });
      expect(explicitA.fields.name).toBe("Hero in A");
    });
  });

  describe("post-write invalidation and refresh (Bug 2)", () => {
    it("evicts matching readRef, actorUuid or sceneUuid entries scoped to world without touching others", async () => {
      const { runtime } = createVmRuntime();
      const actor1Ref1 = await stashReadRef(runtime, {
        actorUuid: "Actor.a1",
        world: { origin: "http://localhost:30000", id: "world-a" },
        fields: { name: "Hero v1" },
      });
      const actor1Ref2 = await stashReadRef(runtime, {
        actorUuid: "Actor.a1",
        world: { origin: "http://127.0.0.1:30000", id: "world-a" },
        fields: { name: "Hero v2" },
      });
      const actor1OtherWorld = await stashReadRef(runtime, {
        actorUuid: "Actor.a1",
        world: { origin: "http://localhost:30000", id: "world-b" },
        fields: { name: "Hero in B" },
      });
      const actor2Ref = await stashReadRef(runtime, {
        actorUuid: "Actor.a2",
        world: { origin: "http://localhost:30000", id: "world-a" },
        fields: { name: "Sidekick" },
      });
      const sceneRef = await stashReadRef(runtime, {
        sceneUuid: "Scene.s1",
        world: { origin: "http://localhost:30000", id: "world-a" },
        fields: { name: "Tavern" },
      });

      await invalidateInPageReadRefs(runtime, {
        readRef: actor1Ref1,
        actorUuid: "Actor.a1",
        world: { origin: "http://127.0.0.1:30000", id: "world-a" },
      });

      // Both Actor.a1 entries in world-a are gone.
      await expectCliError(
        resolveInPageReadRef(runtime, actor1Ref1, { actorUuid: "Actor.a1" }),
        "READ_REF_INVALID"
      );
      await expectCliError(
        resolveInPageReadRef(runtime, actor1Ref2, { actorUuid: "Actor.a1" }),
        "READ_REF_INVALID"
      );
      await expectCliError(
        resolveInPageReadRef(runtime, undefined, {
          actorUuid: "Actor.a1",
          world: { origin: "http://localhost:30000", id: "world-a" },
        }),
        "INPUT_INVALID"
      );

      // Actor.a1 in world-b, Actor.a2 in world-a, and Scene.s1 in world-a remain intact.
      expect(
        (
          await resolveInPageReadRef(runtime, actor1OtherWorld, {
            actorUuid: "Actor.a1",
            world: { origin: "http://localhost:30000", id: "world-b" },
          })
        ).fields.name
      ).toBe("Hero in B");
      expect(
        (await resolveInPageReadRef(runtime, actor2Ref, { actorUuid: "Actor.a2" })).fields.name
      ).toBe("Sidekick");
      expect(
        (await resolveInPageReadRef(runtime, sceneRef, { sceneUuid: "Scene.s1" })).fields.name
      ).toBe("Tavern");

      // Best-effort: never throws when transport fails or source has no runtime.
      await expect(
        invalidateInPageReadRefs(
          {
            async callRuntime() {
              throw new Error("boom");
            },
          },
          { actorUuid: "Actor.a1" }
        )
      ).resolves.toBeUndefined();
      await expect(
        invalidateInPageReadRefs({}, { sceneUuid: "Scene.s1" })
      ).resolves.toBeUndefined();
    });

    it("stashes a fresh valid readState from a write receipt while evicting the old readRef", async () => {
      const { runtime } = createVmRuntime();
      const world = { origin: "http://localhost:30000", id: "world-a" };
      const oldRef = await stashReadRef(runtime, {
        actorUuid: "Actor.a1",
        world,
        fields: { name: "Before" },
      });

      await runWriteWithReadRefSync(
        runtime,
        { readRef: oldRef, actorUuid: "Actor.a1", world, requireFields: true },
        async () => ({
          status: "completed",
          actorUuid: "Actor.a1",
          readState: {
            actorUuid: "Actor.a1",
            world,
            fields: { name: "After" },
            include: ["items"],
          },
        })
      );

      // Old readRef was evicted.
      await expectCliError(
        resolveInPageReadRef(runtime, oldRef, { actorUuid: "Actor.a1", world }),
        "READ_REF_INVALID"
      );
      // Implicit lookup finds the newly stashed post-write readState.
      const refreshed = await resolveInPageReadRef(runtime, undefined, {
        actorUuid: "Actor.a1",
        world,
      });
      expect(refreshed.fields.name).toBe("After");
    });

    it("evicts on partial/indeterminate/stale write errors after dispatch, and preserves cache on clean rejection", async () => {
      const { runtime } = createVmRuntime();
      const world = { origin: "http://localhost:30000", id: "world-a" };
      const ref = await stashReadRef(runtime, {
        actorUuid: "Actor.a1",
        world,
        fields: { name: "Hero" },
      });

      // Clean rejection (e.g. ACTION_FORBIDDEN / INPUT_INVALID) does NOT evict.
      await expectCliError(
        runWriteWithReadRefSync(runtime, { readRef: ref, actorUuid: "Actor.a1", world }, async () => {
          throw new CliError("ACTION_FORBIDDEN", "GM required");
        }),
        "ACTION_FORBIDDEN"
      );
      expect(
        (await resolveInPageReadRef(runtime, ref, { actorUuid: "Actor.a1", world })).fields.name
      ).toBe("Hero");

      // Partial/indeterminate error DOES evict because page state may have changed.
      await expectCliError(
        runWriteWithReadRefSync(runtime, { readRef: ref, actorUuid: "Actor.a1", world }, async () => {
          throw new CliError("JOB_INDETERMINATE", "interrupted", { status: "indeterminate" }, { retry: false });
        }),
        "JOB_INDETERMINATE"
      );
      await expectCliError(
        resolveInPageReadRef(runtime, ref, { actorUuid: "Actor.a1", world }),
        "READ_REF_INVALID"
      );
    });

    it("maps targetUuid to the affected Actor or Scene identity for image-apply", () => {
      expect(targetUuidReadRefIdentity("Actor.a1")).toEqual({ actorUuid: "Actor.a1" });
      expect(targetUuidReadRefIdentity("Actor.a1.Item.i1")).toEqual({ actorUuid: "Actor.a1" });
      expect(targetUuidReadRefIdentity("Scene.s1")).toEqual({ sceneUuid: "Scene.s1" });
      expect(targetUuidReadRefIdentity("Item.i1")).toEqual({});
      expect(targetUuidReadRefIdentity(undefined)).toEqual({});
    });
  });

  describe("Foundry fields map enforcement (Bug 3)", () => {
    const world = { origin: "http://localhost:30000", id: "fake-world" };

    it("rejects readStates missing a plain-object fields map in normalizeSdkReadState and validateReadStateObject", () => {
      for (const badFields of [undefined, null, [], "not-an-object", 42]) {
        const candidate: Record<string, any> = {
          actorUuid: "Actor.a1",
          world,
          ...(badFields !== undefined ? { fields: badFields } : {}),
        };
        expect(() => normalizeSdkReadState(candidate)).toThrowError(CliError);
        try {
          normalizeSdkReadState(candidate);
        } catch (error) {
          expect((error as CliError).code).toBe("READ_REF_INVALID");
          expect((error as CliError).message).toContain("missing a valid Foundry fields map");
        }

        expect(() =>
          validateReadStateObject(candidate, { actorUuid: "Actor.a1" }, "--read-ref", {
            requireFields: true,
          })
        ).toThrowError(CliError);
      }

      const valid = normalizeSdkReadState({
        actorUuid: "Actor.a1",
        world,
        fields: { name: "Hero", "system.attributes.hp.value": 20 },
      });
      expect(valid).toEqual({
        actorUuid: "Actor.a1",
        world,
        fields: { name: "Hero", "system.attributes.hp.value": 20 },
        include: [],
      });
    });
  });
});
