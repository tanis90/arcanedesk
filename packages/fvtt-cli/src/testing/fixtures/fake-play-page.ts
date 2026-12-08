import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createFakePage, type FakePage } from "../fake-page.js";

type FakeCollection<T> = T[] & {
  get(id: string): T | null;
  values(): T[];
};

function collection<T extends { id?: string }>(items: T[]): FakeCollection<T> {
  const values = [...items] as FakeCollection<T>;
  Object.defineProperty(values, "get", {
    enumerable: false,
    value: (id: string): T | null => values.find(item => item.id === id) ?? null,
  });
  Object.defineProperty(values, "values", {
    enumerable: false,
    value: (): T[] => values,
  });
  return values;
}

function fakeItem(overrides: Record<string, any> = {}): Record<string, any> {
  const id = String(overrides.id ?? "item-1");
  return {
    id,
    uuid: String(overrides.uuid ?? `Item.${id}`),
    name: String(overrides.name ?? "Fake Item"),
    type: String(overrides.type ?? "loot"),
    system: { quantity: 1, equipped: false, activities: {}, ...(overrides.system ?? {}) },
    flags: {},
    ...overrides,
  };
}

function fakeActor(overrides: Record<string, any> = {}): Record<string, any> {
  const id = String(overrides.id ?? "actor-1");
  const items = (overrides.items as FakeCollection<any> | undefined) ?? collection([fakeItem()]);
  return {
    id,
    uuid: String(overrides.uuid ?? `Actor.${id}`),
    name: String(overrides.name ?? "Fake Actor"),
    type: String(overrides.type ?? "npc"),
    folder: null,
    img: null,
    prototypeToken: {},
    items,
    system: {
      attributes: {
        hp: { value: 10, max: 10, temp: 0 },
        ac: { value: 10, flat: null, calc: "natural" },
      },
      abilities: {
        str: { value: 10 },
        dex: { value: 10 },
        con: { value: 10 },
        int: { value: 10 },
        wis: { value: 10 },
        cha: { value: 10 },
      },
      ...(overrides.system ?? {}),
    },
    statuses: [],
    flags: {},
    effects: collection([]),
    ...overrides,
  };
}

function fakeScene(overrides: Record<string, any> = {}): Record<string, any> {
  const scene: Record<string, any> = {
    id: String(overrides.id ?? "scene-1"),
    uuid: String(overrides.uuid ?? "Scene.scene-1"),
    name: String(overrides.name ?? "Fake Scene"),
    active: true,
    width: 2000,
    height: 1500,
    grid: { size: 100, distance: 5, units: "ft" },
    background: { src: null },
    tokens: collection([]),
    ...overrides,
    toObject(): Record<string, any> {
      return { ...scene };
    },
  };
  return scene;
}

export function fakeGameStub(): {
  game: Record<string, any>;
  globals: Record<string, any>;
} {
  const actor = fakeActor();
  const scene = fakeScene();
  const fromUuid = async (uuid: string): Promise<Record<string, any> | null> => {
    if (uuid === actor.uuid || uuid === actor.id) return actor;
    if (uuid === scene.uuid || uuid === scene.id) return scene;
    for (const item of actor.items) {
      if (uuid === item.uuid || uuid === item.id) return item;
    }
    return null;
  };

  const game: Record<string, any> = {
    ready: true,
    world: { id: "fake-world", title: "Fake World" },
    user: {
      id: "user-gm",
      name: "Gamemaster",
      isGM: true,
      targets: collection([]),
      target: null,
    },
    system: {
      id: "dnd5e",
      title: "Dungeons & Dragons Fifth Edition",
      version: "4.0.0",
    },
    version: "13.0.0",
    release: { version: "13.0.0" },
    actors: collection([actor]),
    scenes: collection([scene]),
    folders: collection([]),
    modules: collection([]),
    items: collection([]),
    packs: [],
    combat: null,
    combats: collection([]),
    canvas: {
      scene,
      ready: true,
      tokens: {
        placeables: [],
        controlled: collection([]),
        get: (): null => null,
        setTargets: (): void => {},
      },
    },
    settings: { get: (): undefined => undefined },
    document: { getElementById: (): null => null },
    ui: { notifications: {} },
    i18n: { localize: (text: string): string => text },
    fromUuid,
  };

  return {
    game,
    globals: {
      game,
      fromUuid,
      CONFIG: {},
      Hooks: { call: (): void => {}, callAll: (): void => {}, on: (): void => {} },
    },
  };
}

function collectionValues(value: any): any[] {
  if (!value) return [];
  if (typeof value.values === "function") return Array.from(value.values());
  if (Array.isArray(value)) return value;
  return Object.values(value);
}

function fromUuidFor(game: Record<string, any>) {
  return async (uuid: string): Promise<Record<string, any> | null> => {
    for (const documentCollection of [game.actors, game.scenes]) {
      for (const document of collectionValues(documentCollection)) {
        if (document?.uuid === uuid || document?.id === uuid) return document;
      }
    }
    for (const actor of collectionValues(game.actors)) {
      for (const item of collectionValues(actor?.items)) {
        if (item?.uuid === uuid || item?.id === uuid) return item;
      }
    }
    return null;
  };
}

export interface FakePlayPageOptions {
  url?: string;
  game?: Record<string, any>;
  runtime?: "real" | "none" | "broken";
  auth?: unknown;
}

const DEFAULT_PLAY_URL = "https://arcanemap.com/user-files/compat/play.html";

let cachedRuntimeSource: string | undefined;

function runtimeSource(): string {
  if (cachedRuntimeSource === undefined) {
    const url = new URL(
      "../../../../../apps/desktop/runtime/mt-agent-runtime.js",
      import.meta.url
    );
    cachedRuntimeSource = readFileSync(url, "utf8");
  }
  return cachedRuntimeSource;
}

export function fakePlayPage(options: FakePlayPageOptions = {}): FakePage {
  const url = options.url ?? DEFAULT_PLAY_URL;
  const stub = fakeGameStub();
  const game = options.game ?? stub.game;
  const fromUuid = fromUuidFor(game);
  game.fromUuid = fromUuid;
  const globals: Record<string, any> = {
    ...stub.globals,
    game,
    fromUuid,
  };
  if (options.auth !== undefined) {
    globals.__MT_AUTH__ = options.auth;
  }

  const page = createFakePage({ kind: "play", url, globals });
  const runtime = options.runtime ?? "real";

  if (runtime === "real") {
    const script = new vm.Script(runtimeSource(), { filename: "mt-agent-runtime.js" });
    script.runInContext(page.context, { timeout: 10000 });
  } else if (runtime === "broken") {
    page.globals.__MT_AGENT_RUNTIME_SOURCE__ = "not a function";
  }

  return page;
}