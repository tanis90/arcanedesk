import { createFakePage, type FakePage } from "../fake-page.js";

/**
 * Minimal standard-Foundry (v13-like) document model used to exercise the
 * shared typed SDK actions through the CLI without a live Foundry instance.
 */

interface FakeFoundryActor {
  documentName: "Actor";
  id: string;
  uuid: string;
  name: string;
  type: string;
  img?: string | null;
  folder?: string | null;
  pack?: null;
  isToken?: boolean;
  prototypeToken: Record<string, any>;
  system: Record<string, any>;
  items: Map<string, any>;
  effects: Map<string, any>;
  flags: Record<string, any>;
  toObject(): Record<string, any>;
  update(patch: Record<string, any>): Promise<void>;
  createEmbeddedDocuments(type: string, entries: any[]): Promise<any[]>;
  deleteEmbeddedDocuments(type: string, ids: string[]): Promise<void>;
  getTokenDocument(placement: Record<string, any>): Promise<any>;
}

function expand(input: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(input)) {
    const parts = key.split(".");
    let target = result;
    for (const part of parts.slice(0, -1)) target = target[part] ??= {};
    target[parts[parts.length - 1]!] = value;
  }
  return result;
}

function patchObject(target: Record<string, any>, patch: Record<string, any>): void {
  for (const [key, value] of Object.entries(patch)) {
    const parts = key.split(".");
    let cursor = target;
    for (const part of parts.slice(0, -1)) {
      cursor = cursor[part] ??= {};
    }
    cursor[parts[parts.length - 1]!] = value;
  }
}

export interface FakeCompendiumPack {
  collection: string;
  documentName?: string;
  metadata: { id: string; package: string; type: string; label: string; packageName?: string };
  label: string;
  locked: boolean;
  ownership: Record<string, string> | null;
  documents: Map<string, any>;
  indexQueries: Array<Record<string, any>>;
  configure(patch: Record<string, any>): Promise<void>;
  unlock(): Promise<void>;
  getDocuments(): Promise<any[]>;
  getIndex(options?: Record<string, any>): Promise<Map<string, any>>;
  createDocuments(entries: Array<Record<string, any>>, options?: Record<string, any>): Promise<any[]>;
  updateDocuments(entries: Array<Record<string, any>>): Promise<any[]>;
}

export interface FakeFoundryPageOptions {
  url: string;
  actors?: Array<Record<string, any>>;
  scenes?: Array<Record<string, any>>;
  packs?: Array<Record<string, any>>;
  /** World Items keyed by uuid (`Item.<id>`), exposed through `game.items`. */
  items?: Map<string, any> | Record<string, any>;
  statusEffects?: Array<{ id: string; name?: string; label?: string }>;
  onAction?: (action: string, args: Record<string, any>) => { value: unknown } | undefined;
}

export type FakeCompendiumPackCollection = FakeCompendiumPack[] & {
  get(id: string): FakeCompendiumPack | null;
  values(): FakeCompendiumPack[];
};

export interface FakeFoundryWorld {
  page: FakePage;
  actors: Map<string, FakeFoundryActor>;
  scenes: Map<string, any>;
  events: string[];
  packs: FakeCompendiumPackCollection;
  findActor(nameOrId: string): FakeFoundryActor | undefined;
}

export function fakeFoundryPage(options: FakeFoundryPageOptions): FakeFoundryWorld {
  const events: string[] = [];
  const actors = new Map<string, FakeFoundryActor>();
  const scenes = new Map<string, any>();
  let serial = 0;

  const makeActor = (data: Record<string, any>, tokenOwner: any = null): FakeFoundryActor => {
    const id = String(data.id ?? data._id ?? `actor${serial++}`);
    const actor: FakeFoundryActor = {
      documentName: "Actor",
      id,
      uuid: `Actor.${id}`,
      name: String(data.name ?? "Actor"),
      type: String(data.type ?? "character"),
      img: data.img ?? null,
      folder: data.folder ?? null,
      pack: null,
      isToken: false,
      prototypeToken: {
        name: data.prototypeToken?.name ?? data.name ?? "Prototype",
        actorLink: data.prototypeToken?.actorLink ?? true,
        width: data.prototypeToken?.width ?? 1,
        height: data.prototypeToken?.height ?? 1,
        disposition: data.prototypeToken?.disposition ?? -1,
        texture: { src: data.prototypeToken?.texture?.src ?? data.img ?? null },
        ring: { enabled: false, subject: { texture: null } },
        ...(data.prototypeToken ?? {}),
      },
      system: {
        abilities: { str: { value: 10 }, dex: { value: 10 }, con: { value: 10 }, int: { value: 10 }, wis: { value: 10 }, cha: { value: 10 } },
        attributes: {
          hp: { value: 20, max: 20, temp: 0 },
          ac: { flat: 14, calc: "flat", value: 14 },
          movement: { walk: 30 },
          senses: {},
        },
        details: { level: 1 },
        ...(data.system ?? {}),
      },
      items: data.items instanceof Map ? data.items : new Map(Object.entries(data.items ?? {})),
      effects: new Map(Object.entries(data.effects ?? {})),
      flags: structuredClone(data.flags ?? {}),
      toObject() {
        return structuredClone({
          _id: this.id,
          name: this.name,
          type: this.type,
          img: this.img,
          folder: this.folder,
          system: this.system,
          items: [...this.items.values()],
          effects: [...this.effects.values()],
          flags: this.flags,
          prototypeToken: this.prototypeToken,
        });
      },
      async update(patch: Record<string, any>) {
        events.push(`actor.update:${this.id}`);
        patchObject(this, patch);
        if (patch.img !== undefined) this.img = patch.img;
      },
      async createEmbeddedDocuments(type: string, entries: any[]) {
        events.push(`actor.createEmbedded:${type}`);
        const created = entries.map(entry => {
          const entryId = entry._id ?? `${type.toLowerCase()}${serial++}`;
          const doc = { id: entryId, _id: entryId, uuid: `${this.uuid}.${type}.${entryId}`, documentName: type, ...entry };
          this.items.set(entryId, doc);
          return doc;
        });
        return created;
      },
      async deleteEmbeddedDocuments(_type: string, ids: string[]) {
        for (const id of ids) this.items.delete(id);
      },
      getTokenDocument: async (placement: Record<string, any>) =>
        new FakeToken(
          {
            ...actor.prototypeToken,
            ...placement,
            actorId: actor.id,
            delta: { system: {}, items: [], effects: [], flags: {} },
          },
          { parent: undefined }
        ),
    };
    Object.defineProperty(actor.prototypeToken, "toObject", {
      enumerable: false,
      configurable: true,
      writable: true,
      value: function toObject(this: Record<string, any>) {
        const data: Record<string, any> = {};
        for (const [key, value] of Object.entries(this)) {
          if (key !== "toObject") data[key] = value;
        }
        return structuredClone(data);
      },
    });
    (actor as any).statuses = new Set<string>();
    (actor as any).toggleStatusEffect = async (key: string, { active = true }: { active?: boolean } = {}) => {
      events.push(`actor.toggleStatusEffect:${key}:${active}`);
      const statuses = (actor as any).statuses as Set<string>;
      if (active) {
        if (!statuses.has(key)) {
          statuses.add(key);
          const effectId = `effect${serial++}`;
          actor.effects.set(effectId, {
            id: effectId,
            _id: effectId,
            uuid: `${actor.uuid}.ActiveEffect.${effectId}`,
            name: key,
            disabled: false,
            statuses: new Set([key]),
            flags: {},
            toObject() {
              return structuredClone({ ...this, statuses: [...this.statuses] });
            },
          });
        }
      } else {
        statuses.delete(key);
        for (const [id, effect] of actor.effects) {
          if ([...(effect.statuses ?? [])].includes(key)) actor.effects.delete(id);
        }
      }
      return true;
    };
    (actor as any).concentration = { effects: [] };
    if (tokenOwner) {
      // Actor-embedded token (unlinked) keeps its own copy.
    }
    actors.set(id, actor);
    return actor;
  };

  for (const actorData of options.actors ?? []) makeActor(actorData);

  class FakeToken {
    id: string;
    uuid: string;
    parent: any;
    documentName = "Token";
    name!: string;
    x!: number;
    y!: number;
    width!: number;
    height!: number;
    elevation!: number;
    hidden!: boolean;
    disposition!: number;
    actorLink!: boolean;
    actorId: string;
    actor: FakeFoundryActor | null;
    texture!: { src: string | null };
    ring!: { enabled: boolean; subject: { texture: any } };
    flags!: Record<string, any>;
    delta?: any;
    constructor(data: Record<string, any>, { parent }: { parent: any }) {
      Object.assign(this, {
        name: "Guard", x: 0, y: 0, width: 1, height: 1, elevation: 0, hidden: false,
        disposition: -1, actorLink: true, flags: {}, texture: { src: null },
        ring: { enabled: false, subject: { texture: null } },
      }, structuredClone(data));
      this.id = String(data._id ?? data.id ?? `t${serial++}`);
      this.parent = parent;
      this.uuid = `${parent?.uuid ?? "Scene.unknown"}.Token.${this.id}`;
      this.actorId = String(data.actorId ?? "");
      this.actor = actors.get(this.actorId) ?? null;
    }
    toObject() {
      const { parent, actor, id, ...data } = this as any;
      return structuredClone({ ...data, _id: id });
    }
    clone(patch: Record<string, any>) {
      const data = this.toObject();
      patchObject(data, patch);
      return new FakeToken(data, { parent: this.parent });
    }
    validate() {
      return true;
    }
  }

  const makeScene = (data: Record<string, any>, opts: { register?: boolean } = { register: true }) => {
    const id = String(data.id ?? data._id ?? `s${serial++}`);
    const scene: any = {
      documentName: "Scene",
      id,
      uuid: `Scene.${id}`,
      name: data.name ?? "Scene",
      width: data.width ?? 4000,
      height: data.height ?? 3000,
      grid: { type: 1, size: 100, distance: 5, units: "ft", ...(data.grid ?? {}) },
      background: { src: null, ...(data.background ?? {}) },
      active: data.active === true,
      flags: structuredClone(data.flags ?? {}),
      tokens: data.tokens instanceof Map ? data.tokens : new Map<string, any>(),
      walls: data.walls ?? [],
      lights: data.lights ?? [],
      tiles: data.tiles ?? [],
      notes: data.notes ?? [],
      sounds: data.sounds ?? [],
      toObject() {
        return structuredClone({
          _id: this.id, name: this.name, width: this.width, height: this.height,
          grid: this.grid, background: this.background, active: this.active,
          flags: this.flags, tokens: [...this.tokens.values()].map(token => token.toObject()),
        });
      },
      clone(patch: Record<string, any>) {
        const next = this.toObject();
        patchObject(next, patch);
        return makeScene(next, { register: false });
      },
      validate() {
        return true;
      },
      async update(patch: Record<string, any>) {
        events.push(`scene.update:${this.id}`);
        patchObject(this, patch);
      },
      async createEmbeddedDocuments(type: string, entries: any[]) {
        events.push(`scene.createEmbedded:${type}`);
        const created = entries.map(entry => {
          const token = new FakeToken(entry, { parent: this });
          this.tokens.set(token.id, token);
          return token;
        });
        return [...created].reverse();
      },
      async updateEmbeddedDocuments(_type: string, entries: any[]) {
        for (const { _id, ...patch } of entries) {
          const target = this.tokens.get(_id);
          if (target) patchObject(target, patch);
        }
      },
      async deleteEmbeddedDocuments(_type: string, ids: string[]) {
        for (const id of ids) this.tokens.delete(id);
      },
      async activate() {
        events.push(`scene.activate:${this.id}`);
        for (const candidate of scenes.values()) candidate.active = candidate === this;
      },
    };
    for (const tokenData of data.tokens instanceof Map ? [...data.tokens.values()] : (data.tokens ?? [])) {
      const token = tokenData instanceof FakeToken ? tokenData : new FakeToken(tokenData, { parent: scene });
      scene.tokens.set(token.id, token);
    }
    if (opts.register !== false) scenes.set(id, scene);
    return scene;
  };

  for (const sceneData of options.scenes ?? []) makeScene(sceneData);
  if (scenes.size === 0) makeScene({ _id: "scene-1", name: "Scene", active: true });

  class FakeSceneClass {
    constructor(data: Record<string, any> = {}) {
      return makeScene(data, { register: false }) as any;
    }
    static async create(data: Record<string, any>) {
      return makeScene(data, { register: true });
    }
  }
  class FakeTokenClass {
    constructor(data: Record<string, any> = {}, options: { parent?: any } = {}) {
      return new FakeToken(data, { parent: options.parent }) as any;
    }
  }
  class FakeActorClass {
    static async create(data: Record<string, any>) {
      events.push("actor.create");
      return makeActor(data);
    }
  }
  class FakeCombatClass {}
  class FakeFolderClass {}

  const packs: FakeCompendiumPack[] = (options.packs ?? []).map(pack => ({
    collection: pack.collection,
    documentName: pack.documentName,
    metadata: { id: String(pack.collection ?? ""), packageName: pack.packageName ?? "test", ...(pack.metadata ?? {}) },
    label: String(pack.label ?? pack.metadata?.label ?? pack.collection ?? ""),
    locked: false,
    ownership: null,
    documents: new Map(),
    indexQueries: [],
    async configure() {},
    async unlock() {},
    async getDocuments() {
      return [];
    },
    async getIndex() {
      return new Map((pack.entries ?? []).map((entry: any) => [entry._id ?? entry.id, entry]));
    },
    async createDocuments(entries: Array<Record<string, any>>) {
      return entries.map(entry => structuredClone(entry));
    },
    async updateDocuments(entries: Array<Record<string, any>>) {
      return entries.map(entry => structuredClone(entry));
    },
  }));

  const createdPacks: Array<Record<string, any>> = [];
  const createCompendiumPack = (config: Record<string, any>): FakeCompendiumPack => {
    const id = `${config.packageName ?? config.package ?? "world"}.${config.name}`;
    const created: FakeCompendiumPack = {
      collection: id,
      documentName: config.type ?? "Item",
      metadata: {
        id,
        package: config.packageName ?? config.package ?? "world",
        type: config.type ?? "Item",
        label: config.label ?? config.name,
      },
      label: config.label ?? config.name,
      locked: config.locked === true,
      ownership: config.ownership ? { ...config.ownership } : null,
      documents: new Map(),
      indexQueries: [],
      async configure(patch: Record<string, any>) {
        if (patch.label !== undefined) {
          created.label = patch.label;
          created.metadata.label = patch.label;
        }
        if (patch.ownership !== undefined) created.ownership = { ...patch.ownership };
        if (patch.locked !== undefined) created.locked = patch.locked === true;
      },
      async unlock() {
        created.locked = false;
      },
      async getDocuments() {
        return [...created.documents.values()].map(doc => ({
          ...doc,
          toObject: () => structuredClone(doc),
        }));
      },
      async getIndex(query: Record<string, any> = {}) {
        created.indexQueries.push(query);
        return new Map(
          [...created.documents.values()].map(doc => [doc._id, { _id: doc._id, name: doc.name, type: doc.type }])
        );
      },
      async createDocuments(entries: Array<Record<string, any>>) {
        for (const entry of entries) created.documents.set(String(entry._id), structuredClone(entry));
        return entries.map(entry => structuredClone(entry));
      },
      async updateDocuments(entries: Array<Record<string, any>>) {
        for (const entry of entries) created.documents.set(String(entry._id), structuredClone(entry));
        return entries.map(entry => structuredClone(entry));
      },
    };
    createdPacks.push(config);
    packs.push(created as unknown as FakeCompendiumPack);
    return created;
  };

  const activeScene = () => [...scenes.values()].find(scene => scene.active) ?? [...scenes.values()][0] ?? null;
  const currentScene = activeScene();

  const game: Record<string, any> = {
    ready: true,
    user: { id: "user-gm", name: "GM", isGM: true, active: true },
    world: { id: "fake-world", title: "Fake World" },
    system: { id: "dnd5e", title: "Dungeons & Dragons 5th Edition", version: "5.3.3" },
    version: "13.351",
    actors,
    scenes,
    packs,
    items: new Map(),
    journal: new Map(),
    combat: null as any,
    combats: new Map(),
    modules: new Map(),
  };

  const fromUuid = async (uuid: string): Promise<any> => {
    for (const scene of scenes.values()) {
      if (scene.uuid === uuid) return scene;
      for (const token of scene.tokens.values()) {
        if (token.uuid === uuid) return token;
      }
    }
    for (const actor of actors.values()) {
      if (actor.uuid === uuid) return actor;
    }
    return null;
  };

  const statusEffects = options.statusEffects ?? [
    { id: "prone", name: "Prone", label: "Prone" },
    { id: "poisoned", name: "Poisoned", label: "Poisoned" },
  ];

  const globals: Record<string, any> = {
    game,
    canvas: { scene: currentScene, ready: true, tokens: { get: () => undefined }, grid: null },
    fromUuid,
    CONFIG: {
      statusEffects,
      Scene: { documentClass: FakeSceneClass },
      Token: { documentClass: FakeTokenClass },
      Actor: { documentClass: FakeActorClass },
      Combat: { documentClass: FakeCombatClass },
      Folder: { documentClass: FakeFolderClass },
      DND5E: {},
    },
    CONST: { GRID_TYPES: { GRIDLESS: 0, SQUARE: 1 } },
    foundry: {
      utils: {
        expandObject: expand,
        randomID: () => `rid${serial++}`,
      },
      documents: {
        collections: {
          CompendiumCollection: {
            created: createdPacks,
            async createCompendium(config: Record<string, any>) {
              return createCompendiumPack(config);
            },
          },
        },
      },
    },
    crypto: globalThis.crypto,
    atob: (value: string) => Buffer.from(String(value), "base64").toString("latin1"),
    Blob: class FakeBlob {
      constructor(readonly bytes: Buffer, readonly type: string) {}
    },
    File: class FakeFile extends (class FakeBlob {
      constructor(readonly bytes: Buffer, readonly type: string) {}
    }) {
      id?: string;
      constructor(parts: any[], readonly name: string, opts: { type?: string } = {}) {
        super(Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p)))), opts.type ?? "");
      }
      get size() {
        return this.bytes.length;
      }
    },
    fetch: async (url: string) => {
      let key = String(url);
      try {
        key = new URL(key).pathname.replace(/^\/+/, "");
      } catch {
        // keep the raw key
      }
      const stored = uploadStore.get(key);
      if (!stored) return { ok: false, body: null } as any;
      return {
        ok: true,
        body: {
          getReader() {
            let done = false;
            return {
              async read() {
                if (done) return { done: true, value: undefined };
                done = true;
                return { done: false, value: new Uint8Array(stored) };
              },
              releaseLock() {},
              cancel: async () => {},
            };
          },
        },
      } as any;
    },
  };

  const uploadStore = new Map<string, Buffer>();
  const uploadedFiles: Array<{ dirPath: string; name: string; type: string; size: number; bytes: Buffer }> = [];
  globals.__FOUNDRY_UPLOADS__ = uploadedFiles;
  globals.FilePicker = {
    async createDirectory(_category: string, target: string) {
      return { dir: target };
    },
    async browse(_category: string, dirPath: string) {
      const prefix = `${dirPath}/`;
      const files = [...uploadStore.keys()].map(path => path.replace(/^https?:\/\/[^/]+/, "")).filter(path => path.startsWith(prefix));
      return { files, dirs: [] };
    },
    async upload(_category: string, dirPath: string, file: any, _options: any, _opts: any) {
      const rel = `${dirPath}/${file.name}`;
      uploadStore.set(rel, file.bytes);
      uploadedFiles.push({ dirPath, name: file.name, type: file.type, size: file.size, bytes: file.bytes });
      return { path: rel, status: "success" };
    },
  };

  const page = createFakePage({ kind: "other", url: options.url, globals });
  page.globals.Scene = FakeSceneClass;
  page.globals.TokenDocument = FakeTokenClass;

  // World Items exposed through `game.items` (Map.get / Map.values / find).
  const worldItems = new Map<string, any>();
  const itemEntries = options.items instanceof Map
    ? [...options.items.entries()]
    : Object.entries(options.items ?? {});
  for (const [key, value] of itemEntries) {
    worldItems.set(String(value?.uuid ?? key), value);
  }
  game.items = worldItems as any;
  // Collection accessors used by Foundry v13 `game.packs`. `get` and `values`
  // are non-enumerable own properties over the shared backing array so they do
  // not shadow Array iteration in `for..of`.
  const packsCollection = packs as unknown as FakeCompendiumPackCollection;
  Object.defineProperty(packsCollection, "get", {
    enumerable: false,
    configurable: true,
    value: (id: string) => packs.find(pack => pack.collection === id) ?? null,
  });
  Object.defineProperty(packsCollection, "values", {
    enumerable: false,
    configurable: true,
    value: (): FakeCompendiumPack[] => packs,
  });
  game.packs = packsCollection;

  page.globals.__FOUNDRY_ACTION_LOG__ = [] as Array<{ action: string; args: any }>;

  return {
    page,
    actors,
    scenes,
    events,
    packs: packsCollection,
    findActor(nameOrId: string) {
      for (const actor of actors.values()) {
        if (actor.uuid === nameOrId || actor.id === nameOrId || actor.name === nameOrId) return actor;
      }
      return undefined;
    },
  };
}
