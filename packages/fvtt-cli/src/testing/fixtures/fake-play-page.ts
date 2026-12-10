import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  createFakePage,
  installImageEnvironment,
  type FakeImageUploadScript,
  type FakePage,
} from "../fake-page.js";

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
  item.update = async (patch: Record<string, unknown>): Promise<Record<string, any>> => {
    for (const [key, value] of Object.entries(patch)) setPath(item, key, value);
    return item;
  };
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
  for (const item of valuesOf<Record<string, any>>(items)) item.parent ??= actor;
  actor.updateEmbeddedDocuments = async (
    _type: string,
    updates: Array<Record<string, any>>
  ): Promise<Record<string, any>[]> => {
    const changed: Record<string, any>[] = [];
    for (const update of updates) {
      const entry = valuesOf<Record<string, any>>(items).find(
        item => item.id === (update._id ?? update.id)
      );
      if (!entry) continue;
      for (const [key, value] of Object.entries(update)) {
        if (key !== "_id") setPath(entry, key, value);
      }
      changed.push(entry);
    }
    return changed;
  };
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

export interface FakeActorWithItemsOptions {
  id?: string;
  uuid?: string;
  name?: string;
  itemNamePrefix?: string;
  activityType?: string;
}

export function fakeActorWithItems(
  count: number,
  options: FakeActorWithItemsOptions = {}
): Record<string, any> {
  const actorId = options.id ?? "actor-1";
  const namePrefix = options.itemNamePrefix ?? "Item";
  const activityType = options.activityType ?? "attack";
  const items = Array.from({ length: Math.max(0, count) }, (_value, index) => {
    const suffix = index + 1;
    const itemId = `${actorId}-item-${suffix}`;
    return fakeItem({
      id: itemId,
      uuid: `Item.${itemId}`,
      name: `${namePrefix} ${suffix}`,
      type: "weapon",
      system: {
        activities: collection([
          fakeActivity({
            id: `${actorId}-activity-${suffix}`,
            name: `Strike ${suffix}`,
            type: activityType,
          }),
        ]),
      },
    });
  });
  return fakeActor({
    id: actorId,
    uuid: options.uuid ?? `Actor.${actorId}`,
    name: options.name ?? "Fake Actor",
    items: collection(items),
  });
}

function fakeToken(
  actor: Record<string, any>,
  sceneId: string,
  overrides: Record<string, any> = {}
): Record<string, any> {
  const id = String(overrides.id ?? "token-1");
  const token: Record<string, any> = {
    id,
    uuid: `Scene.${sceneId}.Token.${id}`,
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
    ...overrides,
  };
  token.id = id;
  token.uuid = String(overrides.uuid ?? `Scene.${sceneId}.Token.${id}`);
  token.name = String(overrides.name ?? actor.name);
  token.actor = overrides.actor ?? actor;
  token.actorId = String(overrides.actorId ?? actor.id);
  token.texture = { src: null, ...(overrides.texture ?? {}) };
  token.ring = {
    enabled: false,
    subject: { texture: null },
    ...(overrides.ring ?? {}),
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

function fakeJournalEntry(overrides: Record<string, any> = {}): Record<string, any> {
  const id = String(overrides.id ?? "journal-1");
  const imagePage: Record<string, any> = {
    id: "page-image-1",
    uuid: `JournalEntry.${id}.JournalEntryPage.page-image-1`,
    documentName: "JournalEntryPage",
    name: "Image Page",
    type: "image",
    src: null,
  };
  imagePage.toObject = (): Record<string, any> => ({
    id: imagePage.id,
    uuid: imagePage.uuid,
    name: imagePage.name,
    type: imagePage.type,
    src: imagePage.src,
  });
  const textPage: Record<string, any> = {
    id: "page-text-1",
    uuid: `JournalEntry.${id}.JournalEntryPage.page-text-1`,
    documentName: "JournalEntryPage",
    name: "Text Page",
    type: "text",
    text: { content: "" },
  };
  textPage.toObject = (): Record<string, any> => ({
    id: textPage.id,
    uuid: textPage.uuid,
    name: textPage.name,
    type: textPage.type,
    text: textPage.text,
  });
  const pages = collection([imagePage, textPage]);
  const journal: Record<string, any> = {
    id,
    uuid: `JournalEntry.${id}`,
    documentName: "JournalEntry",
    name: String(overrides.name ?? "Fake Journal"),
    pages,
    ...overrides,
  };
  journal.pages = pages;
  for (const page of valuesOf<Record<string, any>>(pages)) page.parent = journal;
  journal.update = async (patch: Record<string, any>): Promise<Record<string, any>> => {
    if (Array.isArray(patch.pages)) {
      const next = patch.pages.map((data: Record<string, any>) => {
        const existing = valuesOf<Record<string, any>>(pages).find(page => page.id === data.id);
        const page: Record<string, any> = {
          documentName: "JournalEntryPage",
          type: existing?.type ?? "text",
          ...data,
          parent: journal,
        };
        page.toObject = (): Record<string, any> => ({
          id: page.id,
          uuid: page.uuid,
          name: page.name,
          type: page.type,
          src: page.src,
          text: page.text,
        });
        return page;
      });
      journal.pages = collection(next);
    }
    return journal;
  };
  journal.toObject = (): Record<string, any> => ({
    id: journal.id,
    uuid: journal.uuid,
    name: journal.name,
    pages: valuesOf<Record<string, any>>(journal.pages).map(page => page.toObject()),
  });
  return journal;
}

export interface FakeSceneWithTokensOptions {
  sceneId?: string;
  sceneName?: string;
  actionsPerToken?: number;
  actorNamePrefix?: string;
}

export interface FakeSceneWithTokensResult {
  scene: Record<string, any>;
  tokens: Array<Record<string, any>>;
  actors: Array<Record<string, any>>;
}

export function fakeSceneWithTokens(
  count: number,
  options: FakeSceneWithTokensOptions = {}
): FakeSceneWithTokensResult {
  const sceneId = options.sceneId ?? "scene-1";
  const actionsPerToken = options.actionsPerToken ?? 20;
  const actorNamePrefix = options.actorNamePrefix ?? "Token Actor";
  const actors: Array<Record<string, any>> = [];
  const tokens: Array<Record<string, any>> = [];
  for (let index = 1; index <= Math.max(0, count); index += 1) {
    const actor = fakeActorWithItems(actionsPerToken, {
      id: `actor-${index}`,
      name: `${actorNamePrefix} ${index}`,
    });
    const token = fakeToken(actor, sceneId, {
      id: `token-${index}`,
      name: `Token ${index}`,
    });
    actors.push(actor);
    tokens.push(token);
  }
  const fallbackToken = tokens[0] ?? fakeToken(fakeActor(), sceneId);
  const scene = fakeScene(
    {
      id: sceneId,
      name: options.sceneName ?? "Fake Scene",
      tokens: collection(tokens),
    },
    fallbackToken
  );
  return { scene, tokens, actors };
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
    for (const journal of valuesOf<Record<string, any>>(game.journal)) {
      if (journal?.uuid === uuid || journal?.id === uuid) return journal;
      for (const page of valuesOf<Record<string, any>>(journal?.pages)) {
        if (page?.uuid === uuid || page?.id === uuid) return page;
      }
    }
    return null;
  };
}

export interface FakeGameStubOptions {
  actors?: Array<Record<string, any>>;
  scenes?: Array<Record<string, any>>;
  scene?: Record<string, any>;
  targets?: Array<Record<string, any>>;
  journal?: Array<Record<string, any>>;
}

export function fakeGameStub(options: FakeGameStubOptions = {}): {
  game: Record<string, any>;
  globals: Record<string, any>;
} {
  const fallbackActor = fakeActor();
  const fallbackToken = fakeToken(fallbackActor, "scene-1");
  const fallbackScene = fakeScene({}, fallbackToken);
  fallbackScene.tokens = collection([fallbackToken]);

  const actors = options.actors ?? [fallbackActor];
  const scenes = options.scenes ?? [fallbackScene];
  const scene = options.scene ?? scenes[0] ?? fallbackScene;
  const placeables = valuesOf<Record<string, any>>(scene.tokens);
  const targets = options.targets ?? (placeables.length > 0 ? placeables : [fallbackToken]);

  const game: Record<string, any> = {
    ready: true,
    world: { id: "fake-world", title: "Fake World" },
    user: {
      id: "user-gm",
      name: "Gamemaster",
      isGM: true,
      targets: collection(targets),
      target: null,
    },
    system: {
      id: "dnd5e",
      title: "Dungeons & Dragons Fifth Edition",
      version: "4.0.0",
    },
    version: "13.0.0",
    release: { version: "13.0.0" },
    actors: collection(actors),
    scenes: collection(scenes),
    journal: collection(options.journal ?? [fakeJournalEntry()]),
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
        placeables,
        controlled: collection([]),
        get: (id: string): Record<string, any> | null => scene.tokens.get(id),
        setTargets: (): void => {},
      },
    },
    settings: { get: (): undefined => undefined },
    document: { getElementById: (): null => null },
    ui: { notifications: {} },
    i18n: { localize: (text: string): string => text },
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
  bootDelayMs?: number;
  imageUpload?: boolean | FakeImageUploadScript;
  imageDecode?: Map<string, { width: number; height: number }>;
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
  if (options.imageUpload !== undefined) {
    installImageEnvironment(globals, {
      upload: options.imageUpload,
      ...(options.imageDecode !== undefined ? { decode: options.imageDecode } : {}),
    });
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

  if (options.bootDelayMs !== undefined) {
    const delay = Math.max(0, options.bootDelayMs);
    game.ready = false;
    page.globals.__MT_READY__ = false;
    page.globals.setTimeout(() => {
      game.ready = true;
      page.globals.__MT_READY__ = true;
    }, delay);
  }

  return page;
}
