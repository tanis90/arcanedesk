import { createHash } from "node:crypto";
import vm from "node:vm";

export type FakePageKind = "play" | "lobby" | "auth" | "other";

export interface FakeUploadCall {
  dirPath: string;
  name: string;
  type: string;
  size: number;
  bytes: Buffer;
}

export interface FakeImageUploadScript {
  url?: string | ((call: FakeUploadCall) => string | Promise<string>);
  fail?: boolean;
  pending?: boolean;
}

export interface FakeImageEnvironmentOptions {
  upload: boolean | FakeImageUploadScript;
  decode?:
    | Map<string, { width: number; height: number }>
    | Record<string, { width: number; height: number }>;
  calls?: FakeUploadCall[];
}

class FakeBlob {
  constructor(
    readonly bytes: Buffer,
    readonly type: string
  ) {}
}

class FakeImageFile extends FakeBlob {
  readonly name: string;
  readonly lastModified: number;

  constructor(parts: Array<Buffer | Uint8Array | string>, name: string, options: { type?: string } = {}) {
    super(
      Buffer.concat(parts.map(part => (Buffer.isBuffer(part) ? part : Buffer.from(part)))),
      options.type ?? ""
    );
    this.name = name;
    this.lastModified = Date.now();
  }

  get size(): number {
    return this.bytes.length;
  }
}

export function installImageEnvironment(
  sandbox: Record<string, any>,
  options: FakeImageEnvironmentOptions
): void {
  const calls = options.calls ?? [];
  sandbox.__IMAGE_UPLOADS__ = calls;
  const decode =
    options.decode instanceof Map
      ? options.decode
      : new Map(Object.entries(options.decode ?? {}));
  sandbox.__IMAGE_DECODE_MAP__ = decode;
  if (sandbox.__MT_AUTH__ === undefined) {
    sandbox.__MT_AUTH__ = { accessToken: "x" };
  }

  sandbox.atob = (value: string): string =>
    Buffer.from(String(value), "base64").toString("latin1");
  sandbox.Blob = FakeBlob;
  sandbox.File = FakeImageFile;
  sandbox.fetch = async (input: string): Promise<Record<string, unknown>> => {
    if (typeof input !== "string" || !input.startsWith("data:")) {
      throw new Error("The fake page fetch only supports data URLs");
    }
    const comma = input.indexOf(",");
    if (comma < 0) throw new Error("Invalid data URL");
    const meta = input.slice(5, comma).split(";");
    const mimeType = meta[0] ?? "";
    const bytes = Buffer.from(input.slice(comma + 1), "base64");
    return { ok: true, blob: async () => new FakeBlob(bytes, mimeType) };
  };
  sandbox.createImageBitmap = async (blob: FakeBlob): Promise<Record<string, unknown>> => {
    const bytes = Buffer.from(blob?.bytes ?? []);
    const key = createHash("sha256").update(bytes).digest("hex");
    const dimensions = decode.get(key);
    if (!dimensions) {
      throw new Error("IMAGE_DECODE_FAILED: no scripted dimensions for these bytes");
    }
    return {
      width: dimensions.width,
      height: dimensions.height,
      close: (): void => {},
    };
  };

  const script: FakeImageUploadScript =
    typeof options.upload === "boolean" ? {} : options.upload;
  sandbox.FilePicker = {
    upload: async (
      category: unknown,
      dirPath: unknown,
      file: FakeImageFile,
      ..._rest: unknown[]
    ): Promise<Record<string, string>> => {
      const call: FakeUploadCall = {
        dirPath: String(dirPath ?? ""),
        name: String(file?.name ?? ""),
        type: String(file?.type ?? ""),
        size: Number(file?.size ?? 0),
        bytes: Buffer.from(file?.bytes ?? []),
      };
      calls.push(call);
      if (script.fail) throw new Error("IMAGE_UPLOAD_FAILED: scripted upload failure");
      if (script.pending) return new Promise<Record<string, string>>(() => {});
      const url =
        typeof script.url === "function"
          ? await script.url(call)
          : script.url ?? `https://files.example/${call.name}`;
      return { url };
    },
  };
}

export interface FakeFile {
  name: string;
  size: number;
  lastModified: number;
  bytes?: Buffer;
}

export interface FakeElement {
  tagName: string;
  attributes: Record<string, string>;
  style: Record<string, unknown>;
  children: FakeElement[];
  isConnected: boolean;
  files: FakeFile[];
  setAttribute(name: string, value: unknown): void;
  getAttribute(name: string): string | null;
  appendChild(child: FakeElement): FakeElement;
  removeChild(child: FakeElement): FakeElement;
  addEventListener(): void;
  removeEventListener(): void;
  focus(): void;
  click(): void;
  querySelector(): null;
}

export interface FakePage {
  readonly kind: FakePageKind;
  readonly globals: Record<string, any>;
  readonly files: FakeFile[];
  readonly nodes: Map<string, any>;
  readonly context: vm.Context;
  setUrl(url: string): void;
  setFiles(files: FakeFile[]): void;
  dispose(): void;
}

interface FakeLocation {
  href: string;
  origin: string;
  pathname: string;
  search: string;
  hash: string;
  protocol: string;
  host: string;
  hostname: string;
  port: string;
  assign(url: string): void;
  replace(url: string): void;
  toString(): string;
}

function createElement(tagName: string): FakeElement {
  const element: FakeElement = {
    tagName: tagName.toUpperCase(),
    attributes: {},
    style: {},
    children: [],
    isConnected: true,
    files: [],
    setAttribute(name: string, value: unknown): void {
      element.attributes[name] = String(value);
    },
    getAttribute(name: string): string | null {
      return element.attributes[name] ?? null;
    },
    appendChild(child: FakeElement): FakeElement {
      element.children.push(child);
      return child;
    },
    removeChild(child: FakeElement): FakeElement {
      const index = element.children.indexOf(child);
      if (index >= 0) element.children.splice(index, 1);
      return child;
    },
    addEventListener(): void {},
    removeEventListener(): void {},
    focus(): void {},
    click(): void {},
    querySelector(): null {
      return null;
    },
  };
  return element;
}

export function createFakePage(options: {
  kind: FakePageKind;
  url: string;
  globals?: Record<string, any>;
}): FakePage {
  const sandbox: Record<string, any> = { ...(options.globals ?? {}) };
  const files: FakeFile[] = [];
  const nodes = new Map<string, any>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const location: FakeLocation = {
    href: "",
    origin: "",
    pathname: "",
    search: "",
    hash: "",
    protocol: "",
    host: "",
    hostname: "",
    port: "",
    assign(url: string): void {
      const hook = sandbox.__FAKE_LOCATION_ASSIGN__;
      if (typeof hook === "function") hook(url);
      page.setUrl(url);
    },
    replace(url: string): void {
      const hook = sandbox.__FAKE_LOCATION_ASSIGN__;
      if (typeof hook === "function") hook(url);
      page.setUrl(url);
    },
    toString(): string {
      return location.href;
    },
  };

  const document = {
    body: createElement("body"),
    documentElement: createElement("html"),
    readyState: "complete",
    createElement,
    querySelector: (): null => null,
    getElementById: (): null => null,
    addEventListener(): void {},
    removeEventListener(): void {},
  };

  const fakeConsole = {
    log(): void {},
    info(): void {},
    warn(): void {},
    error(): void {},
    debug(): void {},
    trace(): void {},
  };

  const applyUrl = (url: string): void => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      location.href = url;
      return;
    }
    location.href = parsed.href;
    location.origin = parsed.origin;
    location.pathname = parsed.pathname;
    location.search = parsed.search;
    location.hash = parsed.hash;
    location.protocol = parsed.protocol;
    location.host = parsed.host;
    location.hostname = parsed.hostname;
    location.port = parsed.port;
  };

  const trackedSetTimeout = ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback(...args);
    }, ms);
    timers.add(timer);
    return timer;
  }) as typeof setTimeout;

  const trackedClearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
    timers.delete(timer);
    clearTimeout(timer);
  }) as typeof clearTimeout;

  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  sandbox.parent = sandbox;
  sandbox.location = location;
  sandbox.document = document;
  sandbox.console = fakeConsole;
  sandbox.setTimeout = trackedSetTimeout;
  sandbox.clearTimeout = trackedClearTimeout;
  sandbox.URL = URL;
  sandbox.URLSearchParams = URLSearchParams;

  applyUrl(options.url);

  const context = vm.createContext(sandbox);

  const page: FakePage = {
    kind: options.kind,
    globals: sandbox,
    files,
    nodes,
    context,
    setUrl(url: string): void {
      applyUrl(url);
    },
    setFiles(next: FakeFile[]): void {
      files.length = 0;
      files.push(...next);
    },
    dispose(): void {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      nodes.clear();
    },
  };

  return page;
}