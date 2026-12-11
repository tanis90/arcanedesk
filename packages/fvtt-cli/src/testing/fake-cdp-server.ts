import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename } from "node:path";
import vm from "node:vm";
import { WebSocket, WebSocketServer } from "ws";
import type { FakeFile, FakePage } from "./fake-page.js";

export interface FakeScreenshot {
  data: string;
}

export interface FakeTargetSpec {
  id?: string;
  url: string;
  title?: string;
  page: FakePage;
  screenshot?: FakeScreenshot;
}

export interface FakeTarget {
  id: string;
  type: "page";
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
  page: FakePage;
  screenshot?: FakeScreenshot;
  readonly screenshotCalls: Array<Record<string, unknown>>;
}

interface InternalTarget extends FakeTarget {
  frameId: string;
  contextId: number;
  sockets: Set<WebSocket>;
  dropAfterNextDispatch: boolean;
  delayNextDispatchMs: number;
}

interface CdpMessage {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface CdpFailure {
  exceptionDetails: {
    exceptionId: number;
    text: string;
    exception: {
      type: "object";
      className: string;
      description: string;
    };
    lineNumber: number;
    columnNumber: number;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

class CdpDispatchError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
}

function valueType(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "object";
  if (Array.isArray(value)) return "object";
  return typeof value;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return !!value && typeof value === "object" && typeof (value as any).then === "function";
}

function classNameOf(value: unknown): string {
  if (value === null) return "Object";
  const constructor = (value as any)?.constructor;
  return typeof constructor?.name === "string" ? constructor.name : "Object";
}

export class FakeCdpServer {
  static async start(targets: FakeTargetSpec[]): Promise<FakeCdpServer> {
    const server = new FakeCdpServer();
    await server.listen();
    for (const target of targets) server.addTarget(target);
    return server;
  }

  private readonly httpServer: Server;
  private readonly webSocketServer: WebSocketServer;
  private readonly internalTargets: InternalTarget[] = [];
  private readonly nodeGroups = new Map<string, string | undefined>();
  private nextTargetNumber = 1;
  private nextContextId = 1;
  private nextExceptionId = 1;
  private nextObjectId = 1;
  private listeningPort = 0;
  private closed = false;

  private constructor() {
    this.httpServer = createServer((request, response) => this.handleHttp(request, response));
    this.webSocketServer = new WebSocketServer({ server: this.httpServer });
    this.webSocketServer.on("connection", (socket, request) => {
      this.handleConnection(socket as WebSocket, request);
    });
  }

  get port(): number {
    return this.listeningPort;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.listeningPort}`;
  }

  get targets(): FakeTarget[] {
    return this.internalTargets;
  }

  addTarget(spec: FakeTargetSpec): FakeTarget {
    const id = spec.id ?? `page-${this.nextTargetNumber++}`;
    if (this.internalTargets.some(target => target.id === id)) {
      throw new Error(`Duplicate fake target id: ${id}`);
    }
    const target: InternalTarget = {
      id,
      type: "page",
      title: spec.title ?? id,
      url: spec.url,
      webSocketDebuggerUrl: `ws://127.0.0.1:${this.listeningPort}/devtools/page/${id}`,
      page: spec.page,
      ...(spec.screenshot ? { screenshot: spec.screenshot } : {}),
      screenshotCalls: [],
      frameId: `frame-${id}`,
      contextId: this.nextContextId++,
      sockets: new Set<WebSocket>(),
      dropAfterNextDispatch: false,
      delayNextDispatchMs: 0,
    };
    this.internalTargets.push(target);
    return target;
  }

  removeTarget(id: string): void {
    const index = this.internalTargets.findIndex(target => target.id === id);
    if (index < 0) return;
    const [target] = this.internalTargets.splice(index, 1);
    if (!target) return;
    for (const socket of target.sockets) {
      try {
        socket.terminate();
      } catch {
        // Ignore already-closed sockets.
      }
    }
    target.sockets.clear();
    target.page.dispose();
  }

  crash(id: string): void {
    this.removeTarget(id);
  }

  navigate(id: string, url: string): void {
    const target = this.internalTargets.find(entry => entry.id === id);
    if (!target) return;
    this.navigateTarget(target, url);
  }

  dropAfterNextDispatch(id: string): void {
    const target = this.internalTargets.find(entry => entry.id === id);
    if (target) target.dropAfterNextDispatch = true;
  }

  delayNextDispatch(id: string, ms: number): void {
    const target = this.internalTargets.find(entry => entry.id === id);
    if (target) target.delayNextDispatchMs = Math.max(0, ms);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const target of this.internalTargets) {
      for (const socket of target.sockets) {
        try {
          socket.terminate();
        } catch {
          // Ignore already-closed sockets.
        }
      }
      target.sockets.clear();
      target.page.dispose();
    }
    await new Promise<void>(resolve => {
      this.webSocketServer.close(() => resolve());
    });
    await new Promise<void>(resolve => {
      this.httpServer.close(() => resolve());
      this.httpServer.closeAllConnections();
    });
  }

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(0, "127.0.0.1", () => {
        const address = this.httpServer.address();
        if (!address || typeof address === "string") {
          reject(new Error("Fake CDP server did not get a TCP address"));
          return;
        }
        this.listeningPort = address.port;
        resolve();
      });
    });
  }

  private handleHttp(request: IncomingMessage, response: ServerResponse): void {
    const pathname = (() => {
      try {
        return new URL(request.url ?? "/", this.origin).pathname;
      } catch {
        return "/";
      }
    })();

    if (request.method === "GET" && pathname === "/json/list") {
      this.writeJson(response, this.internalTargets.map(target => ({
        id: target.id,
        type: target.type,
        title: target.title,
        url: target.url,
        webSocketDebuggerUrl: target.webSocketDebuggerUrl,
      })));
      return;
    }

    if (request.method === "GET" && pathname === "/json/version") {
      this.writeJson(response, { Browser: "FakeChrome/1", "Protocol-Version": "1.3" });
      return;
    }

    response.statusCode = 404;
    response.end("Not found");
  }

  private writeJson(response: ServerResponse, value: unknown): void {
    const body = JSON.stringify(value);
    response.statusCode = 200;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Content-Length", Buffer.byteLength(body));
    response.end(body);
  }

  private handleConnection(socket: WebSocket, request: IncomingMessage): void {
    let pathname = "";
    try {
      pathname = new URL(request.url ?? "/", this.origin).pathname;
    } catch {
      socket.close();
      return;
    }
    const match = /^\/devtools\/page\/(.+)$/.exec(pathname);
    const id = match ? decodeURIComponent(match[1]!) : "";
    const target = this.internalTargets.find(entry => entry.id === id);
    if (!target) {
      socket.close(1008, "Unknown target");
      return;
    }

    target.sockets.add(socket);
    socket.on("close", () => {
      target.sockets.delete(socket);
    });
    socket.on("error", () => {
      target.sockets.delete(socket);
    });
    socket.on("message", raw => {
      void this.handleMessage(target, socket, raw.toString());
    });
  }

  private async handleMessage(
    target: InternalTarget,
    socket: WebSocket,
    raw: string
  ): Promise<void> {
    let message: CdpMessage;
    try {
      message = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }
    if (!message || typeof message.id !== "number" || typeof message.method !== "string") {
      return;
    }

    try {
      const result = await this.dispatch(target, socket, message);
      if (result !== undefined) this.send(socket, { id: message.id, result });
    } catch (error) {
      const code = error instanceof CdpDispatchError ? error.code : -32603;
      this.send(socket, {
        id: message.id,
        error: {
          code,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async dispatch(
    target: InternalTarget,
    socket: WebSocket,
    message: CdpMessage
  ): Promise<unknown> {
    const params = message.params ?? {};

    switch (message.method) {
      case "Page.enable":
        return {};
      case "Page.getFrameTree":
        return {
          frameTree: {
            frame: {
              id: target.frameId,
              loaderId: `loader-${target.id}`,
              url: target.url,
              securityOrigin: originOf(target.url),
              mimeType: "text/html",
            },
            childFrames: [],
          },
        };
      case "Page.navigate": {
        const url = String(params.url ?? target.url);
        this.navigateTarget(target, url);
        return { frameId: target.frameId, loaderId: `loader-${target.id}` };
      }
      case "Page.reload":
        this.navigateTarget(target, target.url);
        return {};
      case "Page.bringToFront":
        return {};
      case "Page.captureScreenshot": {
        if (!target.screenshot) {
          throw new CdpDispatchError(-32000, "Fake page cannot capture screenshots");
        }
        target.screenshotCalls.push({ ...params });
        return { data: target.screenshot.data };
      }
      case "Runtime.enable":
        this.emit(target, "Runtime.executionContextCreated", {
          context: this.contextDescription(target),
        });
        return {};
      case "Runtime.callFunctionOn":
        return await this.callFunctionOn(target, socket, params);
      case "Runtime.evaluate":
        return await this.evaluate(target, params);
      case "DOM.enable":
        return {};
      case "DOM.setFileInputFiles":
        return await this.setFileInputFiles(target, params);
      case "Runtime.releaseObjectGroup": {
        const group = params.objectGroup;
        for (const [objectId, objectGroup] of this.nodeGroups) {
          if (objectGroup === group) {
            target.page.nodes.delete(objectId);
            this.nodeGroups.delete(objectId);
          }
        }
        return {};
      }
      default:
        throw new CdpDispatchError(-32601, "Method not found");
    }
  }

  private send(socket: WebSocket, message: unknown): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  private emit(target: InternalTarget, method: string, params: unknown): void {
    for (const socket of target.sockets) {
      this.send(socket, { method, params });
    }
  }

  private contextDescription(target: InternalTarget): Record<string, unknown> {
    return {
      id: target.contextId,
      origin: originOf(target.url),
      name: "",
      auxData: { isDefault: true, type: "default", frameId: target.frameId },
    };
  }

  private navigateTarget(target: InternalTarget, url: string): void {
    const previousContextId = target.contextId;
    target.page.setUrl(url);
    target.url = url;
    target.page.nodes.clear();
    target.page.setFiles([]);
    target.contextId = this.nextContextId++;

    this.emit(target, "Page.frameNavigated", {
      frame: {
        id: target.frameId,
        loaderId: `loader-${target.id}`,
        url,
        securityOrigin: originOf(url),
        mimeType: "text/html",
      },
    });
    this.emit(target, "Runtime.executionContextDestroyed", {
      executionContextId: previousContextId,
    });
    this.emit(target, "Runtime.executionContextsCleared", {});
    this.emit(target, "Runtime.executionContextCreated", {
      context: this.contextDescription(target),
    });
  }

  private async callFunctionOn(
    target: InternalTarget,
    socket: WebSocket,
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (target.dropAfterNextDispatch) {
      target.dropAfterNextDispatch = false;
      try {
        await this.executeFunction(target, params);
      } catch {
        // The response is intentionally lost.
      } finally {
        socket.close();
      }
      return undefined;
    }

    if (target.delayNextDispatchMs > 0) {
      const delay = target.delayNextDispatchMs;
      target.delayNextDispatchMs = 0;
      await sleep(delay);
    }

    try {
      const value = await this.executeFunction(target, params);
      return this.resultFor(target, value, params);
    } catch (error) {
      return this.exceptionFor(error);
    }
  }

  private async executeFunction(
    target: InternalTarget,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const declaration = String(params.functionDeclaration ?? "");
    const script = new vm.Script(`(${declaration})`, { filename: "fake-page-function.js" });
    const callable = script.runInContext(target.page.context) as (...args: unknown[]) => unknown;
    const callArguments = Array.isArray(params.arguments)
      ? params.arguments.map(argument => (argument as { value?: unknown } | undefined)?.value)
      : [];
    return await Promise.resolve(Reflect.apply(callable, undefined, callArguments));
  }

  private async evaluate(
    target: InternalTarget,
    params: Record<string, unknown>
  ): Promise<unknown> {
    try {
      const expression = String(params.expression ?? "undefined");
      let value: unknown = vm.runInContext(expression, target.page.context);
      if (isThenable(value)) value = await value;
      return this.resultFor(target, value, params);
    } catch (error) {
      return this.exceptionFor(error);
    }
  }

  private resultFor(
    target: InternalTarget,
    value: unknown,
    params: Record<string, unknown>
  ): unknown {
    if (params.returnByValue === false && value !== null && typeof value === "object") {
      const objectId = `object-${this.nextObjectId++}`;
      target.page.nodes.set(objectId, value);
      this.nodeGroups.set(objectId, params.objectGroup as string | undefined);
      return {
        result: {
          type: "object",
          className: classNameOf(value),
          objectId,
        },
      };
    }

    return {
      result: {
        type: valueType(value),
        ...(value === undefined ? {} : { value }),
      },
    };
  }

  private exceptionFor(error: unknown): CdpFailure {
    const name =
      error && typeof error === "object" && typeof (error as any).name === "string"
        ? (error as any).name
        : "Error";
    const message =
      error && typeof error === "object" && "message" in error
        ? String((error as any).message)
        : String(error);
    return {
      exceptionDetails: {
        exceptionId: this.nextExceptionId++,
        text: "Uncaught (in promise)",
        exception: {
          type: "object",
          className: name,
          description: `${name}: ${message}\n    at <fake-page>`,
        },
        lineNumber: 0,
        columnNumber: 0,
      },
    };
  }

  private async setFileInputFiles(
    target: InternalTarget,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const paths = Array.isArray(params.files) ? params.files.map(String) : [];
    const bound: FakeFile[] = [];
    for (const filePath of paths) {
      try {
        const info = await stat(filePath);
        bound.push({
          name: basename(filePath),
          size: info.size,
          lastModified: info.mtimeMs,
        });
      } catch {
        bound.push({ name: basename(filePath), size: 0, lastModified: 0 });
      }
    }

    target.page.setFiles(bound);
    const objectId = typeof params.objectId === "string" ? params.objectId : "";
    const element = objectId ? target.page.nodes.get(objectId) : undefined;
    if (element && typeof element === "object") {
      (element as { files?: FakeFile[] }).files = target.page.files;
    }
    return {};
  }
}