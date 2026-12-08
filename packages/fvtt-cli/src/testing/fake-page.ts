import vm from "node:vm";

export type FakePageKind = "play" | "lobby" | "auth" | "other";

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
      page.setUrl(url);
    },
    replace(url: string): void {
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