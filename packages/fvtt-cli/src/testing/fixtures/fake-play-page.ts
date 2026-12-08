import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createFakePage, type FakePage } from "../fake-page.js";

type FakeCollection<T> = T[] & {
  get(id: string): T | null;
  values(): T[];
  find(predicate: (item: T) => boolean): T | undefined;
  has(id: string): boolean;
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
  Object.defineProperty(values, "find", {
    enumerable: false,
    value: (predicate: (item: T) => boolean): T | undefined => {
      for (const item of values) {
        if (predicate(item)) return item;
      }
      return undefined;
    },
  });
  Object.defineProperty(values, "has", {
    enumerable: false,
    value: (id: string): boolean => values.some(item => item.id === id),
  });
  return values;
}

function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function setPath(target: Record<string, any>, path: string, value: unknown): void {
  const parts = path.split(".");
  let node: Record<string, any> = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index]!;
    if (!node[key] || typeof node[key] !== "object") node[key] = {};
    node = node[key] as Record<string, any>;
  }
  node[parts[parts.length - 1]!] = value;
}

function fakeActivity(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: "activity-1",
    name: "Strike",
    type: "attack",
    activation: { type: "action" },
    target: { affects: { type: "creature", count: 1 } },
    range: { value: 5, units: "ft" },
    damage: { parts: [{ number: 1, denomination: 6, bonus: "" }] },
    consumption: {},
    flags: {},
    midiProperties: {},
    ...overrides,
  };
}

function fakeItem(overrides: Record<string, any> = {}): Record<string, any> {
  const id = String(overrides.id ?? "item-1");
  const system = {
    quantity: 1,
    equipped: true,
    activities: collection([fakeActivity()]),
    identifier: "fake-strike",
    ...(overrides.system ?? {}),
  };
  const item: Record<string, any> = {
    id,
    uuid: String(overrides.uuid ?? `Item.${id}`),
    name: String(overrides.name ?? "Training Sword"),
    type: String(overrides.type ?? "weapon"),
    system,
    flags: {},
    ...overrides,
  };
  item.system = system;
  return item;
}

function fakeActor(overrides: Record<string, any> = {}): Record<string, any> {
  const id = String(overrides.id ?? "actor-1");
  const items =
    (overrides.items as FakeCollection<any> | undefined) ?? collection([fakeItem()]);
  const prototypeToken: Record<string, any> = {
    name: String(overrides.name ?? "Fake Actor"),
    width: 1,
    height: 1,
    disposition: -1,
    texture: { src: null },
    ring: { enabled: false, subject: { texture: null } },
    ...(overrides.prototypeToken ?? {}),
  };
  prototypeToken.toObject = (): Record<string, any> => clonePlain(prototypeToken);

  const actor: Record<string, any> = {
    id,
    uuid: String(overrides.uuid ?? `Actor.${id}`),
    name: String(overrides.name ?? "Fake Actor"),
    type: String(overrides.type ?? "npc"),
    documentName: "Actor",
    pack: null,
    isToken: false,
    folder: null,
    img: null,
    prototypeToken,
    items,
    system: {
      attributes: {
        hp: { value: 10, max: 10, temp: 0 },
        ac: { value: 10, flat: 10, calc: "natural" },
      },
      abilities: {
        str: { value: 10 },
        dex: { value: 10 },
        con: { value: 10 },
        int: { value: 10 },
        wis: { value: 10 },
        cha: { value: 10 },
      },
      spells: {},
      ...(overrides.system ?? {}),
    },
    statuses: [],
    flags: {},
    effects: collection([]),
    ...overrides,
  };
  actor.items = items;
  actor.prototypeToken = prototypeToken;
  actor.update = async (patch: Record<string, unknown>): Promise<Record<string, any>> => {
    for (const [key, value] of Object.entries(patch)) setPath(actor, key, value);
    return actor;
  };
  actor.toObject = (): Record<string, any> => ({
    id: actor.id,
    uuid: actor.uuid,
    name: actor.name,
    type: actor.type,
    folder: actor.folder,
    img: actor.img,
    prototypeToken: prototypeToken.toObject(),
    system: clonePlain(actor.system),
    flags: clonePlain(actor.flags),
  });
  return actor;
}

function fakeToken(actor: Record<string, any>, sceneId: string): Record<string, any> {
  const token: Record<string, any> = {
    id: "token-1",
    uuid: `Scene.${sceneId}.Token.token-1`,
    name: actor.name,
    documentName: "Token",
    actor,
    actorId: actor.id,
    actorLink: true,
    disposition: 1,
    hidden: false,
    x: 100,
    y: 100,
    width: 1,
    height: 1,
    elevation: 0,
    texture: { src: null },
    ring: { enabled: false, subject: { texture: null } },
  };
  token.toObject = (): Record<string, any> => ({
    id: token.id,
    uuid: token.uuid,
    name: token.name,
    x: token.x,
    y: token.y,
    hidden: token.hidden,
    disposition: token.disposition,
    width: token.width,
    height: token.height,
    elevation: token.elevation,
    actorId: token.actorId,
    actorLink: token.actorLink,
    texture: clonePlain(token.texture),
    ring: clonePlain(token.ring),
  });
  return token;
}

function fakeScene(
  overrides: Record<string, any> = {},
  token: Record<string, any>
): Record<string, any> {
  const id = String(overrides.id ?? "scene-1");
  const grid = { type: 1, size: 100, distance: 5, units: "ft", ...(overrides.grid ?? {}) };
  const background = { src: null, ...(overrides.background ?? {}) };
  const tokens = (overrides.tokens as FakeCollection<any> | undefined) ?? collection([token]);
  const scene: Record<string, any> = {
    id,
    uuid: String(overrides.uuid ?? `Scene.${id}`),
    name: String(overrides.name ?? "Fake Scene"),
    documentName: "Scene",
    pack: null,
    active: true,
    width: 2000,
    height: 1500,
    grid,
    background,
    tokens,
    flags: {},
    ...overrides,
  };
  scene.tokens = tokens;
  scene.grid = grid;
  scene.background = background;
  for (const entry of valuesOf<Record<string, any>>(tokens)) entry.parent = scene;

  scene.update = async (patch: Record<string, unknown>): Promise<Record<string, any>> => {
    for (const [key, value] of Object.entries(patch)) setPath(scene, key, value);
    return scene;
  };
  scene.createEmbeddedDocuments = async (
    _type: string,
    data: Array<Record<string, any>>
  ): Promise<Record<string, any>[]> => {
    const created: Record<string, any>[] = [];
    for (const entry of data) {
      const token = fakeToken(
        { id: entry.actorId, uuid: `Actor.${entry.actorId}`, name: entry.name },
        scene.id
      );
      Object.assign(token, entry);
      token.parent = scene;
      tokens.push(token);
      created.push(token);
    }
    return created;
  };
  scene.updateEmbeddedDocuments = async (
    _type: string,
    updates: Array<Record<string, any>>
  ): Promise<Record<string, any>[]> => {
    const changed: Record<string, any>[] = [];
    for (const update of updates) {
      const entry = tokens.get(String(update._id));
      if (!entry) continue;
      for (const [key, value] of Object.entries(update)) {
        if (key !== "_id") setPath(entry, key, value);
      }
      changed.push(entry);
    }
    return changed;
  };
  scene.deleteEmbeddedDocuments = async (
    _type: string,
    ids: string[]
  ): Promise<void> => {
    for (const id of ids) {
      const index = tokens.findIndex(entry => entry.id === id);
      if (index >= 0) tokens.splice(index, 1);
    }
  };
  scene.toObject = (): Record<string, any> => ({
    id: scene.id,
    uuid: scene.uuid,
    name: scene.name,
    active: scene.active,
    width: scene.width,
    height: scene.height,
    grid: clonePlain(grid),
    background: clonePlain(background),
    tokens: valuesOf<Record<string, any>>(tokens).map(entry => entry.toObject()),
    flags: clonePlain(scene.flags),
  });
  return scene;
}

function valuesOf<T>(value: any): T[] {
  if (!value) return [];
  if (typeof value.values === "function") return Array.from(value.values()) as T[];
  if (Array.isArray(value)) return value;
  return Object.values(value) as T[];
}

function fromUuidFor(game: Record<string, any>) {
  return async (uuid: string): Promise<Record<string, any> | null> => {
    for (const documentCollection of [game.actors, game.scenes]) {
      for (const document of valuesOf<Record<string, any>>(documentCollection)) {
        if (document?.uuid === uuid || document?.id === uuid) return document;
      }
    }
    for (const scene of valuesOf<Record<string, any>>(game.scenes)) {
      for (const token of valuesOf<Record<string, any>>(scene?.tokens)) {
        if (token?.uuid === uuid || token?.id === uuid) return token;
      }
    }
    for (const actor of valuesOf<Record<string, any>>(game.actors)) {
      for (const item of valuesOf<Record<string, any>>(actor?.items)) {
        if (item?.uuid === uuid || item?.id === uuid) return item;
      }
    }
    return null;
  };
}

export function fakeGameStub(): {
  game: Record<string, any>;
  globals: Record<string, any>;
} {
  const actor = fakeActor();
  const token = fakeToken(actor, "scene-1");
  const scene = fakeScene({}, token);
  scene.tokens = collection([token]);

  const game: Record<string, any> = {
    ready: true,
    world: { id: "fake-world", title: "Fake World" },
    user: {
      id: "user-gm",
      name: "Gamemaster",
      isGM: true,
      targets: collection([token]),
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
    modules: collection([{ id: "dnd5e", version: "4.0.0", active: true }]),
    items: collection([]),
    packs: [],
    combat: null,
    combats: collection([]),
    canvas: {
      scene,
      ready: true,
      tokens: {
        placeables: [token],
        controlled: collection([]),
        get: (id: string): Record<string, any> | null => scene.tokens.get(id),
        setTargets: (): void => {},
      },
    },
    settings: { get: (): undefined => undefined },
    document: { getElementById: (): null => null },
    ui: { notifications: {} },
    i18n: { localize: (text: string): string => text },
    fromUuid: fromUuidFor({ actors: collection([actor]), scenes: collection([scene]) }),
  };
  game.fromUuid = fromUuidFor(game);

  const CONFIG = {
    statusEffects: [
      { id: "prone", name: "Prone" },
      { id: "blinded", name: "Blinded" },
    ],
    Actor: {
      documentClass: {
        create: async (): Promise<null> => null,
        prototype: { toggleStatusEffect: async (): Promise<void> => {} },
      },
    },
    Scene: {
      documentClass: {
        create: async (): Promise<null> => null,
      },
    },
    DND5E: { spellcasting: {} },
  };

  return {
    game,
    globals: {
      game,
      fromUuid: game.fromUuid,
      CONFIG,
      CONST: { GRID_TYPES: { SQUARE: 1, HEX: 2 } },
      Hooks: { call: (): void => {}, callAll: (): void => {}, on: (): void => {} },
      __MT_READY__: true,
    },
  };
}

export interface FakePlayPageOptions {
  url?: string;
  game?: Record<string, any>;
  runtime?: "real" | "none" | "broken";
  auth?: unknown;
  bootFatal?: string;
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

function attachBootFatal(page: FakePage, code: string): void {
  const element = {
    tagName: "DIV",
    attributes: { "data-mt-error-code": code },
    textContent: `错误代码：${code}`,
    getAttribute(name: string): string | null {
      return name === "data-mt-error-code" ? code : null;
    },
    setAttribute(): void {},
    addEventListener(): void {},
    removeEventListener(): void {},
  };
  page.globals.document.querySelector = (selector: string): unknown =>
    selector === "#mt-boot-fatal [data-mt-error-code]" || selector === "#mt-boot-fatal"
      ? element
      : null;
  page.globals.document.getElementById = (id: string): unknown =>
    id === "mt-boot-fatal" ? element : null;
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
  if (options.bootFatal) attachBootFatal(page, options.bootFatal);
  const runtime = options.runtime ?? "real";

  if (runtime === "real") {
    const script = new vm.Script(runtimeSource(), { filename: "mt-agent-runtime.js" });
    script.runInContext(page.context, { timeout: 10000 });
  } else if (runtime === "broken") {
    page.globals.__MT_AGENT_RUNTIME_SOURCE__ = "not a function";
  }

  return page;
}