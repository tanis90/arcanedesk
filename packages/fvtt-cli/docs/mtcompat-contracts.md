# Arcane CLI mtcompat 适配：冻结合同（M0）

本文是 [`mtcompat-adaptation-plan.md`](./mtcompat-adaptation-plan.md) 的实现合同。方案回答"为什么"，本文回答"具体是什么"：模块边界、文件所有权、稳定接口、算法、命令面与测试接线。子代理只依赖本文，不读取其他子代理未完成的工作区。

真源对照（实现时必须以真源为准，本文只是摘要）：

- 页面 runtime：[`apps/desktop/runtime/mt-agent-runtime.js`](../../../apps/desktop/runtime/mt-agent-runtime.js)（v0.10.0 / protocolVersion 4）。入口 `window.__MT_AGENT_RUNTIME__(action, args, options)`，源串 `window.__MT_AGENT_RUNTIME_SOURCE__`，错误 `Error("CODE: message")`，GM 门 `options.requireGM !== false && !game.user.isGM → ACTION_FORBIDDEN`。
- 大厅服务：`mt-foundry-compat/web/lobby-service.mjs`（`LOBBY_SERVICE_VERSION = 6`），经 `globalThis.__MT_LOBBY_SERVICE__` 的同名方法 `.lobbyCampaignsList(args)` 等或 `.dispatch(action, args)` 调用；错误对象带 `.code`。
- Desktop 宿主适配：[`foundry-services.js`](../../../apps/desktop/src/main/foundry-services.js)（readRef/readState、executeAction 解析、conditionsSet 注入）、[`mt-lobby-client.js`](../../../apps/desktop/src/main/mt-lobby-client.js)（preflight/调用/Job）、[`mt-lobby-file.js`](../../../apps/desktop/src/main/mt-lobby-file.js)（原生 File 绑定）、[`lobby-tools.js`](../../../apps/desktop/src/main/lobby-tools.js)、[`direct-foundry-runtime.js`](../../../apps/desktop/src/main/direct-foundry-runtime.js)（页面源采用：句柄在位注入委托而非序列化源体）、[`page-profiles.js`](../../../apps/desktop/src/main/page-profiles.js)（受信 origin 与路径）。

## 1. 模块布局与文件所有权

```text
packages/fvtt-cli/
  docs/mtcompat-adaptation-plan.md        方案（主代理）
  docs/mtcompat-contracts.md              本文（主代理）
  src/
    errors.ts            CliError / errorToJson（M1a 扩展 retry/alternatives）
    json.ts              既有 JSON 读写（不改语义）
    output.ts            M1a：envelope、32 KiB 上限、artifact 原子写入、路径脱敏
    page-profile.ts      M1a：profile 归一、受信 origin、PATH 覆盖、urlDigest
    page-target.ts       M1a：/json/list → 按 page kind 选 target
    page-runtime.ts      M1b：MtPageClient（连接、采用页面 runtime、握手、call、错误/中断归一）
    cdp-client.ts        既有（M1b 只允许新增方法，不改既有行为）
    foundry-runtime.ts   既有（M1b 仅做行为保持重构：暴露 callRuntime）
    cli.ts               既有（M1a 改全局选项/tabs/路由守卫；之后不再改）
    mt-commands/
      index.ts           M1a 建立：汇总注册（M1b 加一行 play；M2/M3 不改）
      play.ts            M1b：prep/play 命令注册
      lobby.ts           M1a 空桩 → M2 替换
      skills.ts          M1a 空桩 → M3 替换
    mt-play/*.ts         M1b：命令实现（read-state、context 分页、execute-action、page-eval…）
    mt-lobby/*.ts        M2：LobbyClient、文件围栏、导入/Job、选包、合集、navigate/return
    mt-skills/*.ts       M3：setup、skill list/pull、bundle 校验、baseline
    testing/
      fake-cdp-server.ts M1a：FakeCdpServer（M2/M3 只调用，不改）
      fake-page.ts       M1a：node:vm 页面模型（真实执行传入函数体）
      run-cli.ts         M1a：子进程运行 dist/cli.js
      fixtures/fake-play-page.ts   M1a 建，M1b 扩 game 桩
      fixtures/fake-lobby-page.ts  M1a 建最小版，M2 扩服务状态机
      fixtures/zip.ts             M2：测试 ZIP 生成
    **/*.test.ts         vitest（`src/**/*.test.ts`）
  skills/                M3：6 个 skill + bundle.json（baseline manifest）
  scripts/publish-cli-skills.mjs   M3
  package.json           M1a 改 test 脚本/加 ws；M3 改 files/scripts。M2 不改。
```

所有权规则：串行集成点只有 `cli.ts`、`mt-commands/index.ts`、`package.json`、`tsconfig.build.json`、`testing/fake-cdp-server.ts`。M2 与 M3 并行时互不触碰这些文件，也互不读取对方目录。

## 2. Profile 与目标选择

```ts
// page-profile.ts
export type ProfileId = "foundry" | "mtcompat";
export type PageKind = "game" | "join" | "play" | "lobby" | "auth" | "other";
export interface ClassifiedUrl {
  url: string; origin: string; pathname: string;
  profile: ProfileId | null;   // null = 非 http(s) 或无法解析
  page: PageKind;
  trusted: boolean;            // profile === "mtcompat"（受信 origin 命中）
  campaignId: string | null;   // 仅 play：?campaign= 非空时
}
export const PROFILE_OVERRIDES_ENV = "ARCANE_FVTT_PROFILE_OVERRIDES"; // { "<url prefix>": "mtcompat"|"foundry" }
export function classifyUrl(url: string, overrides?: Record<string, string>): ClassifiedUrl;
export function loadProfileOverrides(env = process.env): Record<string, string>; // 非法 JSON → {}
export function parseProfileFlag(value: string|undefined): "auto"|ProfileId; // 其他值 → INPUT_INVALID
export function urlDigest(url: string): string; // 见 §5
```

- mtcompat：受信 origin 精确为 `https://arcanemap.ssskill.cn`、`https://arcanemap.com`、`https://arcanemap.cn`，或命中 overrides 前缀；pathname 匹配 `/\/user-files\/compat(?:-[\w-]+)?\/play\.html$/` → play，`…\/lobby\.html$` → lobby，`/^\/auth(?:\/|$)/` → auth。query/hash 不参与判定。
- foundry：其他 http(s) 页面；`/game` → game，`/join` → join。
- `--profile auto|foundry|mtcompat`：是期望/过滤器，不是授权。`mtcompat` 只在受信页面上成立；选中页面与期望不符 → `PROFILE_MISMATCH`。
- overrides 命中但前缀指向非受信站点时，`--profile mtcompat` 也不能让它获得能力：overrides 的语义就是"把这个前缀视为 mtcompat 受信"，因此命中即 trusted（与 Desktop `ARCANEDESK_PANEL_PROFILE_OVERRIDES` 同构）。测试用 `{"http://127.0.0.1:<port>/": "mtcompat"}`。

```ts
// page-target.ts
export interface PageTarget extends CdpTarget { classified: ClassifiedUrl }
export interface SelectTargetOptions {
  endpoint: CdpEndpoint; targetId?: string; targetUrl?: string;
  profile: "auto" | ProfileId; pageKinds: PageKind[];   // 命令所需页面类型
}
export async function listPageTargets(endpoint): Promise<PageTarget[]>;
export async function selectPageTarget(options): Promise<{ target: PageTarget; profile: ProfileId; page: PageKind }>;
```

- 过滤顺序：`target.type === "page" && webSocketDebuggerUrl` → `--target-id`（精确）→ `--target-url`（origin，或 origin+pathname 精确；query 忽略）→ profile 过滤（auto 不限）→ `pageKinds`。
- 0 个候选 → `TARGET_UNAVAILABLE`；>1 → `TARGET_UNAVAILABLE`，`details.candidates` 列出 `{id,title,url,page}`；不选第一个。
- 选中后若 `profile !== expectedProfile`（期望非 auto）→ `PROFILE_MISMATCH`。
- `tabs` 输出每个 page target 增加 `profile`（`"foundry"|"mtcompat"|null`）、`page`、`trusted`；保留原有字段。

## 3. 输出、错误与退出码

```ts
// output.ts
export const MAX_STDOUT_BYTES = 32 * 1024;
export interface Artifact { path: string; bytes: number; sha256: string } // path 原样返回调用方传入形式
export function emitSuccess(value: { data: unknown; meta?: Record<string, unknown> }): void;
// 序列化 { ok:true, data, meta }（2 空格缩进 + 换行）；超过 MAX_STDOUT_BYTES → 抛 OUTPUT_TOO_LARGE，且不输出任何字节
export async function writeArtifact(filePath: string, value: unknown): Promise<Artifact>;
// 规则见 §4；返回的 artifact.path 不做 realpath
export function redactLocalPaths(text: string): string;
// 把 /home/…、/Users/…、/tmp/…、/var/…、/opt/…、/private/…、C:\…、\\… 替换为 [path]；保留 http(s) URL
export function sha256Hex(text: string): string;
export function canonicalJson(value: unknown): string; // 见 §5
```

- 成功：`{ "ok": true, "data": {}, "meta": { "profile": "mtcompat", "page": "play", "action": "…", "target": { "id": "…" } } }`，退出码 0。
- 失败：`{ "ok": false, "error": { "code": "…", "message": "…", "details": {}, "retry": false } }`，退出码 1。`retry` 只在写调用已 dispatch 且结果不确定时出现，且值恒为 `false`；其他错误不输出 `retry` 键。
- `errorToJson` 扩展：`CliError` 可携带 `retry?: false` 与 `alternatives?: string[]`，输出进 `error`。
- commander 参数错误保持 commander 自身行为（stderr + 退出码 2）。
- Foundry 既有命令输出形状不变。
- 稳定错误码（新增命令使用；允许扩展，不得把已知错误折叠成泛化异常）：
  `PROFILE_MISMATCH`、`TARGET_UNAVAILABLE`、`TARGET_CHANGED`、`TARGET_TIMEOUT`、`LOGIN_REQUIRED`、`CAPABILITY_UNAVAILABLE`、`UNSUPPORTED_ON_MTCOMPAT`、`READ_REF_INVALID`、`READ_REF_STALE`、`WORLD_CHANGED`、`STATIC_CONTEXT_REQUIRED`、`STATIC_CONTEXT_STALE`、`TURN_CHANGED`、`JOB_INDETERMINATE`、`JOB_NOT_FOUND`、`IMPORT_FAILED`、`IMPORT_CANCELLED`、`REVISION_MISMATCH`、`PLAN_CHANGED`、`OUTPUT_TOO_LARGE`、`OUTPUT_FILE_EXISTS`、`FILE_OUTSIDE_FENCE`、`FILE_NOT_FOUND`、`FILE_NOT_REGULAR`、`FILE_EMPTY`、`FILE_CHANGED`、`FILE_BIND_FAILED`、`INPUT_INVALID`、`ACTION_FORBIDDEN`、`ABORTED`。
  页面 runtime 返回的其他 `CODE` 原样透传（如 `ACTOR_NOT_FOUND`、`CONDITION_UNSUPPORTED`、`ACTION_REFERENCE_UNKNOWN`）。
- `message` 与 `details` 中不得出现完整本地路径（经 `redactLocalPaths`），`artifact.path` 除外。token、base64、ZIP 字节、`preparationId`、完整 `readState` 不得进入 stdout/stderr/日志。
- `--json <json>`：内联 JSON、`@file`、`@-`（stdin）。`-` 不是 stdin。复用 `parseJsonInput`。
- `--script`（page-eval）：只接受 `@file.js` 或 `@-`。

## 4. Artifact 与文件纪律

- `--out <file>`：文件内容 = 该命令的完整结果 JSON（2 空格缩进、末尾换行），stdout 的 `data` 为投影 + `artifact`。typed 写命令的完整回执与 stdout 投影带同一份 `durability`（见 §9.2）。`--state-out <file>`：文件内容 = 完整 `readState`（不是 envelope）。
- 默认拒绝覆盖：目标已存在（含符号链接）→ `OUTPUT_FILE_EXISTS`，不写任何字节。
- 原子写入：同目录临时文件 `.<basename>.<pid>.<rand>.tmp`，mode `0600`，写入 + fsync，再 `link(tmp, target)`（EEXIST 即拒绝）后 `unlink(tmp)`；失败时清理临时文件。父目录不存在 → `INPUT_INVALID`（不自动创建）。
- 文件只输出调用方传入的路径形式；不输出 realpath。
- 写命令 dispatch 之后再落盘：artifact 失败不改变写入事实。stdout 必须是 `ok:true` + 完整小回执 + `artifactError: { code, message }`；退出码 1。
- 32 KiB 按 `Buffer.byteLength(JSON.stringify(envelope, null, 2) + "\n")` 计算。

## 5. 冻结算法

```text
urlDigest(url):
  u = new URL(url)
  campaign = u.pathname 以 "/play.html" 结尾 ? (u.searchParams.get("campaign") ?? "") : ""
  canonical = JSON.stringify({ origin: u.origin, pathname: u.pathname, ...(campaign ? { campaign } : {}) })
  return "sha256:" + sha256hex(canonical)

canonicalJson(value):
  对象键按 code-unit 升序排序；数组保持顺序；JSON.stringify 无空白；undefined 字段省略（JSON 语义）

planSha256(plan) = "sha256:" + sha256hex(canonicalJson(plan))
  只对 lobbyImportInspect 返回的 plan 计算；preparationId/time戳不在 plan 内。
  --expected-plan-sha256 接受带或不带 "sha256:" 前缀的 64 位小写 hex。
```

## 6. 页面 runtime 采用与调用（page-runtime.ts）

```ts
export interface RuntimeHandle { source: string | null; handle: boolean }
export interface MtCallOptions { requireGM?: boolean; timeoutMs?: number; page: PageKind }
export class MtPageClient {
  constructor(target: PageTarget);
  connect(timeoutMs?): Promise<void>; close(): void;
  readRuntimeHandle(): Promise<RuntimeHandle>;  // { source: window.__MT_AGENT_RUNTIME_SOURCE__, handle: typeof window.__MT_AGENT_RUNTIME__ === "function" }
  adoptRuntime(): Promise<{ version: string | null; protocolVersion: number | null }>; // 注入源就绪 + worldInfo 握手
  call<T>(action: string, args?: object, options?: MtCallOptions): Promise<T>;
  worldInfo(): Promise<WorldInfo>;   // call("worldInfo", {}, { requireGM:false })
  assertWorld(world: { origin: string; id: string }): void; // 与当前 worldInfo 比较，不符 → WORLD_CHANGED
}
export async function withMtPage<T>(client, fn: () => Promise<T>): Promise<T>;
```

采用规则（与 Desktop 同构）：

1. 通过 `Runtime.callFunctionOn` 读取 `{ source, handle }`。source 为空且无句柄 → `CAPABILITY_UNAVAILABLE`（"upgrade the mtcompat front end"）。
2. 注入源：`handle === true` → 首行协议头 + `(async (action, args, options) => globalThis.__MT_AGENT_RUNTIME__(action, args, options))`；否则 source 剥 `export default`、去尾部 `;`/空白，必须能 `new Function("return (" + source + ");")` 解析，注入 source 本体；解析失败 → `CAPABILITY_UNAVAILABLE`。不记录/输出整份源码。
3. 握手 `worldInfo`（`requireGM:false`）：`runtime.name === "mt-agent-runtime"`、`protocolVersion >= 2`，否则 `CAPABILITY_UNAVAILABLE` 并带 `details.runtime`。play 就绪 = `ready === true && world.id != null && user.id != null`。协议握手不替代 action 能力：`ACTION_UNKNOWN` → `CAPABILITY_UNAVAILABLE`。
4. 调用 = `callFunction(injectionSource, [{value:action},{value:args},{value:{requireGM, timeoutMs}}], timeoutMs, onDispatch)`；`onDispatch` 在 CDP 消息发出前置位，用于判定"已 dispatch"。
5. 异常归一（按顺序）：
   - `exceptionDetails.exception.description` 匹配 `/^[A-Za-z]*Error: ([A-Z][A-Z0-9_]{1,64}): ([\s\S]*)$/` → `CliError(code, message, { runtime: { action } })`；`ACTION_FORBIDDEN` 原样。
   - 无 `CODE:` 前缀 → `ERR_FOUNDRY_RUNTIME_EXCEPTION`，details 含 description（已脱敏）。
   - 已 dispatch 且是写调用，发生超时/WebSocket 关闭/导航/执行上下文丢失 → `CliError("JOB_INDETERMINATE", "...interrupted after CDP dispatch; inspect fresh state before any further action.", { status: "indeterminate", action, runtimeStatus }, retry:false)`。读调用 → 原传输错误码（`ERR_CDP_*`/timeout）映射为 `TARGET_CHANGED`/`TARGET_TIMEOUT`。
   - 页面返回的 typed receipt：`status === "completed"` → 正常返回；`status === "rejected"` → `CliError(code ?? "ACTION_REJECTED", message, details = receipt 去掉 status)`；`partial`/`indeterminate` → `CliError(code ?? (partial ? "PARTIAL_WRITE" : "JOB_INDETERMINATE"), message, details = receipt, retry:false)`。
6. 写命令固定 `requireGM:true`；只读与握手 `requireGM:false`。mtcompat 写路径收到 `--no-gm` → `INPUT_INVALID`。

`foundry-runtime.ts` 的 `FoundryRuntimeClient` 增加公开方法 `callRuntime(functionDeclaration, args, timeoutMs, onDispatch)`，`callFunction` 与 `direct()` 改为复用它；对外行为不变，既有 6519 行单测必须原样通过。

play 启动失败探测（M0 探针发现）：页面 `mt-standalone.mjs` 启动失败时渲染 `#mt-boot-fatal [data-mt-error-code]`，文本形如 `错误代码：RULESET_REQUIRED`，且 `__MT_READY__` 永远不会为 true。`doctor`/`wait-ready`/`navigate` 在 play 页每次轮询都读取该元素；存在则立即失败：`error.code` = 覆盖层里的码（如 `RULESET_REQUIRED`、`BOOT_ERROR`），`details.bootErrorCode` 同值，`message` 说明"the play page failed to boot; not retried"。不把这类失败当成超时。

## 7. 路由守卫（cli.ts，M1a）

- 全局选项新增 `--profile <auto|foundry|mtcompat>`（默认 auto，环境变量 `ARCANE_FVTT_PROFILE`）。
- `withRuntime` 开头：按 `--target-id/--target-url/--profile` 对所有 http(s) page 做 `selectPageTarget({ pageKinds: ["game","join","play","lobby","auth"] })`；选中为 mtcompat → 若该命令名在 `MT_COMPAT_UNSUPPORTED_ALTERNATIVES`（方案 §6.4 表）→ 抛 `UNSUPPORTED_ON_MTCOMPAT` + `alternatives`；否则（`login`/`page-reload`/`debug-eval`/`profile-execute-turn` 等）同样按表抛错。找不到任何 http(s) page → 走原 `findFoundryTarget` 的错误。
- `doctor`/`wait-ready`/`login` 与所有新命令不经 `withRuntime` 的 Foundry 路径：它们在 `mt-commands/*` 中按 profile 分派。
- `mt-commands/index.ts` 导出 `registerMtCommands(program, ctx)`；`ctx = { profileFlag, cdpOptions(command) }`。

## 8. FakeCdpServer（testing/fake-cdp-server.ts）

原则：假的远端，CLI 真实。测试不 mock `CdpSession`/`send`；用子进程运行 `dist/cli.js`，经真实 WebSocket 连到本地 fake 端点。

```ts
export interface FakePage {
  readonly kind: "play" | "lobby" | "auth" | "other";
  readonly globals: Record<string, any>;   // vm 沙箱全局对象，测试可直接读写
  readonly files: Array<{ name: string; size: number; lastModified: number; bytes?: Buffer }>; // 文件槽当前内容
  setUrl(url: string): void;
}
export interface FakeTarget { id: string; type: "page"; title: string; url: string; webSocketDebuggerUrl: string; page: FakePage }
export class FakeCdpServer {
  static async start(targets: Array<{ id?: string; url: string; title?: string; page: FakePage }>): Promise<FakeCdpServer>;
  readonly port: number; readonly origin: string;   // http://127.0.0.1:<port>
  readonly targets: FakeTarget[];
  addTarget(spec): FakeTarget; removeTarget(id: string): void;
  navigate(id: string, url: string): void;        // 更新 url，推 Page.frameNavigated（主 frame）+ Runtime.executionContextDestroyed/Cleared + 新 executionContextCreated
  crash(id: string): void;                        // 关闭该 target 的所有 ws 并移除 target
  dropAfterNextDispatch(id: string): void;        // 下一次 Runtime.callFunctionOn 到达后不回包直接断开 ws（indeterminate 注入）
  delayNextDispatch(id: string, ms: number): void;
  close(): Promise<void>;
}
```

端点行为：

- `GET /json/list` 返回 targets（字段同 Chrome：`id,type,title,url,webSocketDebuggerUrl`）；`/json/version` 返回 `{"Browser":"FakeChrome/1","Protocol-Version":"1.3"}`。
- WebSocket `ws://127.0.0.1:<port>/devtools/page/<id>`：按 `{id, method, params}` 分发，响应 `{id, result}` 或 `{id, error:{code,message}}`；支持 `Page.enable`、`Page.getFrameTree`（主 frame id = `frame-<targetId>`）、`Page.navigate`（更新 location，推导航与上下文事件）、`Page.reload`、`Page.bringToFront`、`Runtime.enable`（推 `Runtime.executionContextCreated` {context:{id, auxData:{frameId,isDefault:true,type:"default"}}}）、`Runtime.callFunctionOn`、`Runtime.evaluate`、`DOM.enable`、`DOM.setFileInputFiles`、`Runtime.releaseObjectGroup`、`Page.captureScreenshot`（可返回 error）。未知方法回 error `-32601 Method not found`。
- `Runtime.callFunctionOn`：在 target 的 vm context 里 `new vm.Script("(" + functionDeclaration + ")")`，以 `arguments[].value` 调用，`awaitPromise`；返回值按 `returnByValue` 回 `{ result: { type: "object", value } }`。抛错/拒绝 → `{ exceptionDetails: { exceptionId, text: "Uncaught (in promise)", exception: { type: "object", className: err.name, description: `${err.name}: ${err.message}\n    at <fake-page>` }, lineNumber: 0, columnNumber: 0 } }`。
- `Runtime.evaluate`：`expression` 在 vm context 执行；`returnByValue:false` 时为对象分配 `objectId`（`page.nodes` 映射）并返回 `{ result: { type: "object", className, objectId } }`。
- `DOM.setFileInputFiles({files, objectId})`：把 objectId 对应的 fake 元素标记为文件槽；之后 `page.files` 反映 `{name,size,lastModified}`（size/lastModified 由 fake 自定，测试可通过 `page.files` 预置期望）。
- 页面模型（`fake-page.ts`）：`vm.createContext(sandbox)`，`window === sandbox`，提供 `location`（可 `setUrl`）、`document`（最小：`createElement` 返回带 `setAttribute/style/appendChild/isConnected` 的对象，`body`、`documentElement`）、`console`、`setTimeout/clearTimeout`、`URL/URLSearchParams`（来自 vm 内建）。

Fixtures：

- `fakePlayPage({ game, runtime = "real" | "none" | "broken", auth? })`：默认在沙箱里执行真实的 `apps/desktop/runtime/mt-agent-runtime.js`（读取路径相对本包 `../../apps/desktop/runtime/mt-agent-runtime.js`），使 `__MT_AGENT_RUNTIME__`/`__MT_AGENT_RUNTIME_SOURCE__` 为真；`game` 桩由 fixture 提供（`ready/world/user/system/actors/scenes/canvas/modules/folders/fromUuid/CONFIG/combat`），字段够用即可、缺省字段用宽松对象，M1b 按需扩展。`runtime:"none"` 不装句柄；`"broken"` 装一个无效源串。
- `fakeLobbyPage({ auth?: boolean, service?: "none"|"stub" })`：M1a 只需提供 `__MT_AUTH__` 布尔与 `__MT_LOBBY_SERVICE__` 在位/缺席，供 `tabs/doctor/wait-ready` 测试；M2 扩展为带状态机的服务桩。

```ts
// testing/run-cli.ts
export async function runCli(args: string[], options: { port: number; cwd?: string; env?: Record<string,string>; stdin?: string; timeoutMs?: number }):
  Promise<{ code: number; stdout: string; stderr: string; json: any }>;
// 子进程：node <pkg>/dist/cli.js --host 127.0.0.1 --port <port> ...args
// env 默认注入 ARCANE_FVTT_PROFILE_OVERRIDES = {"http://127.0.0.1:<port>/":"mtcompat"}，移除 ARCANE_FVTT_* 其他变量
export async function withFakeCdp(targets, fn: (server) => Promise<void>): Promise<void>; // 自动 close
```

## 9. 命令面

通用：mtcompat 命令都接受 `--target-id/--target-url/--profile`（全局）、`--timeout <ms>`（runtime 调用超时，默认 30000）、`--out <file>`（有完整结果时）。所有写命令与导航必须 `--yes`；缺失 → `INPUT_INVALID`（"requires --yes after user confirmation"）。`--dry-run` 只用于有真实 inspect/preview 语义的命令。写命令成功输出 `data` = 紧凑回执；完整回执可 `--out`。

### 9.1 连接与诊断（M1b）

| 命令 | 行为 |
|---|---|
| `tabs` | M1a：见 §2 |
| `doctor [--timeout]` | play：握手 + worldInfo → `{ runtime, world, system, user, ready, capabilities, page }`；lobby：`{ auth, runtime, service, protocolVersion, fileInput, page }`；auth → `LOGIN_REQUIRED`。`ok` = 就绪；不要求 GM |
| `wait-ready [--timeout <s>=30] [--interval <ms>=1000]` | play 就绪 = §6 第 3 条；lobby 就绪 = preflight 通过（auth + service + 所需方法）；不把 GM 当 readiness；超时 `TARGET_TIMEOUT` |
| `login` / `page-reload` / `debug-eval` / `profile-execute-turn` | mtcompat → `UNSUPPORTED_ON_MTCOMPAT`；`login` 在 auth/play 未登录时 → `LOGIN_REQUIRED` |
| `navigate --url <url> --yes [--timeout <s>=30]` | 仅受信 mtcompat play/lobby/auth URL；`Page.navigate`；导航后按目标 page kind 等待就绪（auth 只等待 load → 返回 `LOGIN_REQUIRED`）；最终页面重新过受信/档位校验，失败 → `TARGET_CHANGED`，不派发业务 action |
| `world-info [--out]` | `worldInfo` 紧凑投影（runtime/world/system/user/ready/capabilities/page/modules 计数）；`--out` 完整 |

### 9.2 Prep / Play 命令（M1b）

| 命令 | action | CLI 注入 | 说明 |
|---|---|---|---|
| `content-search --json <args> [--out]` | contentSearch | — | 原样透传分页结果 |
| `compendium-browse --json <args> [--out]` | compendiumBrowse | — | 透传；超 32 KiB 需 `--out` |
| `advancement-plan --json <args> [--out]` | advancementPlan | — | 只读 |
| `actor-read --actor-uuid <uuid> [--include a,b] [--limit n] [--cursor c] [--state-out <file>]` | actorRead | — | stdout 去掉 `readState`；`--state-out` 落完整 readState |
| `scene-read --scene-uuid <uuid> [--include a,b] [--limit n] [--cursor c] [--state-out <file>]` | sceneRead | — | 同上 |
| `actor-create --json <args> --request-id <id> --yes [--out]` | actorCreate | `world`, `requestId` | args 原样（name/source/folderId/prototypeToken/items/abilities/image…） |
| `actor-edit --actor-uuid <uuid> --json <changes> --read-state <file> --request-id <id> --yes [--out]` | actorEdit | `actorUuid`, `changes`, `readState`, `world`, `requestId` | |
| `actor-grant-items --actor-uuid <uuid> --json <args> --read-state <file> --request-id <id> --yes [--out]` | actorGrantItems | 同上 | |
| `actor-advance --actor-uuid <uuid> --json <args> --read-state <file> --request-id <id> --yes [--out]` | actorAdvance | 同上 | |
| `scene-apply --json <args> --read-state <file>(update 必需) --request-id <id> --yes [--out]` | sceneApply | `readState`(有则注入), `world`, `requestId` | `operation=create` 不需要 readState |
| `conditions-set --mode prep\|combat --json <{targets,conditions}> --yes [--out]` | conditionsSet | `mode`, `world`, `selectedTokenUuids: []` | `targets[].kind === "selected"` → `INPUT_INVALID` |
| `static-context [--token-uuid] [--action-query] [--offset n] [--limit n≤100] [--out]` | staticContext | — | 投影见下 |
| `play-context [--view current\|turn] [--token-uuid] [--action-query] [--offset] [--limit] [--out]` | playContext | — | 不支持 operation 视图 |
| `execute-action (--action-ref <ref> \| --actions @file) [--target-token-uuid <uuid>]… [--input @file\|--json] [--resolution auto\|narrative] [--advance] --yes [--out]` | staticContext + playContext + executeAction | `world`, `contextRef`, `turn`, `resolvedActions`, `resolution`, `advance` | 单次调用内解析 actionRef（§9.3） |
| `execute-turn`（既有） | executeTurn | — | mtcompat：要求 GM 与 `--yes`，保留 typed interruption 回执，紧凑输出 |
| `battle-context` / `turn-context`（既有） | battleContext / turnContext | — | mtcompat 完整内容只经显式 `--out`；无 `--out` 超 32 KiB → `OUTPUT_TOO_LARGE` |
| `page-eval --script @file.js\|@- --yes [--out] [--timeout]` | pageEval | — | completed → `data = { status, value(投影), touched, missing }`，完整 receipt `--out`；rejected → 错误 envelope（code 来自 receipt） |
| `image-apply` | imageApply | — | P1，本期只在 mtcompat 上返回 `CAPABILITY_UNAVAILABLE`（"local image upload not verified"）；dataPath 输入透传。`sourcePath` 上传链见 [`image-upload-design.md`](./image-upload-design.md)；同文含 `scene-import`（地图导入）设计 |

`requestId`：`/^[A-Za-z0-9._-]{8,128}$/`，不符 → `INPUT_INVALID`。

`--read-state <file>` 校验（写入前）：文件可读且为 JSON 对象；`readState.world` 存在；`readState.actorUuid`/`sceneUuid` 与命令目标一致，否则 `READ_REF_INVALID`；与同次调用 `worldInfo` 的 `{origin,id}` 比较，不一致 → `WORLD_CHANGED`。CLI 不修改、不截断、不替换 `readState`。

static/play context 投影：

```json
{ "schema": "arcane.play.v1", "contextRef": "…", "scope": {}, "turn": {}, "degraded": [], "staticContextValid": true,
  "combatants": [ { "tokenUuid": "…", "tokenId": "…", "actorUuid": "…", "name": "…", "side": "…", "actionCount": 3 } ],
  "total": 12, "offset": 0, "limit": 50, "nextOffset": null,
  "actions": [ { "tokenUuid": "…", "tokenId": "…", "tokenName": "…", "actionRef": "…", "id": "…", "name": "…", "itemId": "…", "activityId": "…", "resolution": "auto", "available": true } ] }
```

- `--token-uuid` 过滤 token；`--action-query` 对 `actionRef/id/name/itemId/activityId` 做大小写无关子串匹配；`--offset/--limit` 分页扁平化 action 条目（默认 50，最大 100）。`staticContextValid` 仅 play-context：与同次调用 `staticContext` 的 `contextRef` 比较；`available` = static 定义在该 token 的 `availableActionIds` 中，narrative 动作按资源判断（与 Desktop `readPlay` 同口径）。过滤只影响 stdout；`--out` 存完整原始结果（static 与 play 分开存时用 `--out` 一次只存当前命令的结果）。
- 写回执投影：`status/code/actorUuid/sceneUuid/revision/steps/warnings(≤50, 每条≤500 字)/verification/recovered/durability`。所有经 `finishWrite`/`finishAssetWrite` 的 typed 写回执在 finish 边界先补 `durability:{status:"not-verified",verificationScope:"current-runtime"}`，再同时用于 stdout 投影和 `--out` 完整回执；runtime 已提供 `durability` 时保留原值，`rejected` 不带该字段。`completed` + `verification` 是**当前页面 runtime** 的终态；`durability.status:"not-verified"` 不表示未保存，只表示尚未用新文档/新会话证明持久化。最终持久化验收用 `navigate --url <同一 play URL> --yes` 等真实导航到新文档后重新 `actor-read` 对照；写命令不自动刷新、重开或重放。其余字段丢弃，完整回执 `--out`。

### 9.3 execute-action 解析（单次调用内）

1. `staticContext` → `playContext`（同次调用）；`play.contextRef !== static.contextRef` → `STATIC_CONTEXT_STALE`（零写）。
2. 对每个 `actionRef` 在 static 的 `combatants[].actions` 查找；找不到 → `ACTION_REFERENCE_UNKNOWN`。`resolvedActions[] = { actionRef, actionId: action.id, sourceTokenUuid: token.tokenUuid, actorUuid: token.actorUuid, itemId, activityId, targetTokenUuids?, input? }`。
3. `scope.combatId` 存在时 `turn` 取 play 的 `turn`，并要求 `--view`/读取在同次调用内（天然满足）；`args = { world, contextRef, turn, resolvedActions, resolution: "auto"|"narrative", advance: boolean }`。
4. `executeAction` 的 rejected/partial 回执按 §6 第 5 条归一。

### 9.4 Lobby 命令（M2）

公共：lobby 命令只选 `pageKinds: ["lobby"]`，不要求 `game`/GM；preflight = 受信 lobby path + `__MT_AUTH__` 布尔 + `__MT_LOBBY_SERVICE__` 在位 + 本次 action 的方法（`service[action]` 函数或 `service.dispatch` 函数）+ `protocolVersion >= 2`（service.version）。缺认证 → `LOGIN_REQUIRED`；缺服务/方法 → `CAPABILITY_UNAVAILABLE`。调用走 Desktop 同款表达式（`service.<action>(args)`，`lobbyRulesetsList` 无方法时 `import("./rulesets.mjs")` 降级），回包 `{ok, value|code,message}`；`error.code` 透传。

| 命令 | 调用 | 要点 |
|---|---|---|
| `lobby-rulesets` | lobbyRulesetsList | 输出 `{ rulesets:[{id,label,system,supportLevel?}] }` |
| `lobby-campaigns [--limit] [--cursor] [--out]` | lobbyCampaignsList | 透传 |
| `lobby-import-start (--dry-run \| --yes --expected-plan-sha256 \<hash\>) --json @import.json [--allow-root \<dir\>]… [--out plan.json] [--wait \<s\>]` | getFileInput + lobbyImportInspect (+ lobbyImportRun) | 流程见下；`--dry-run`/`--yes` 互斥；正式导入必须带 hash |
| `lobby-import-job --job-id \<id\> --expected-url-digest \<d\> (--action status\|cancel) [--wait \<s\>] [--out report.json]` | lobbyImportStatus / lobbyImportCancel | cancel 需 `--yes`；digest 不符 → `TARGET_CHANGED` 零写 |
| `lobby-campaign-packs-get --campaign-id \<id\> [--no-builtins] [--limit] [--cursor] [--out]` | lobbyCampaignPacksGet | 透传 |
| `lobby-campaign-packs-update --campaign-id \<id\> --expected-revision \<rev\> (--dry-run \| --yes) [--add a,b] [--remove a,b] [--json @patch] [--out]` | Get → lobbyCampaignPacksUpdate → Get | revision 不符 → `REVISION_MISMATCH` 零写；输出 `{campaignId, expectedRevision, before:{revision}, updated, write, after:{revision}}` |
| `lobby-packs-read [--pack-id \<id\>] [--query] [--cursor] [--limit ≤50] [--out]` | lobbyPacksList / lobbyPackRead | 无 packId 列库；有则分页预览 |
| `lobby-packs-delete --pack-ids a,b --expected-revision \<rev\> (--dry-run \| --yes) [--out]` | lobbyPacksDeletePreview (+ lobbyPacksDelete) | dry-run 输出预览计数；yes 先比 revision 再删，回读库 revision |
| `lobby-return [--yes] [--timeout <s>=30]` | play 扩展 `navigateToLobby` | 仅受信 play（须 `?campaign=`）/lobby；流程按方案 §5.5；返回 `{status, from, to, returnPlayUrl}` 或 `alreadyInLobby:true` |

导入流程：本地校验（`.zip`、普通文件、非空、cwd 或 `--allow-root` 内、realpath 围栏、流式 sha256，读取中 size/mtime 变化 → `FILE_CHANGED`）→ preflight → `Runtime.evaluate("globalThis.__MT_LOBBY_SERVICE__.getFileInput()", returnByValue:false)` → `DOM.enable` → `DOM.setFileInputFiles({files:[realPath], objectId})` → `lobbyImportInspect({filename,size,sha256,expectedKind?,options:{campaignName?,ruleset?,failurePolicy?}})` → `planSha256(plan)`。

- `expectedKind`：`collection` → 内部 `module`；world（或未指定）必须 `ruleset` 且在 `lobby-rulesets` 结果中。
- dry-run：`data = { dryRun:true, kind, filename, size, sha256, planSha256, planSummary:{kind,entryCount,assetCount,packs?,entries?,…计数}, artifact? }`，不调用 Run。
- 正式：重新 inspect，`planSha256 !== expected` → `PLAN_CHANGED`（`details:{expected, actual, jobStarted:false}`）；一致 → `lobbyImportRun({preparationId})` → `data = { jobStarted:true, jobId, planSha256, target:{id, urlDigest}, waited? }`。`preparationId` 不输出。
- `--wait <s>`：1–600；每 500ms 轮询 status 到终态；终态 failed/cancelled → `ok:false`，`code = IMPORT_FAILED|IMPORT_CANCELLED`，details 为投影；超时仍非终态 → `ok:true` + `waitTimedOut:true`。
- status 投影：`{ jobId, status, terminal, progress, currentItem, failureCount, failureSample(≤5), startedAt, endedAt, elapsedMs, artifact? }`；`--out` 存完整 status 对象（含 report/failures/warnings 全量）。服务 `JOB_NOT_FOUND` 透传；`indeterminate` → `JOB_INDETERMINATE`。
- cancel：`--yes` 后 dispatch；"accepted" 不等于停止；dispatch 后不确定 → `JOB_INDETERMINATE` + `retry:false`。

`lobby-return`：保存当前 play URL 为 `returnPlayUrl`；`navigateToLobby` 的导航中断不是可重放失败；有界轮询受信 lobby preflight（auth/runtime/service）就绪才成功；到 auth → `LOGIN_REQUIRED`；非受信/错误页 → `TARGET_CHANGED`；无法确认 → `JOB_INDETERMINATE`；不自动重试、不改用 page-eval/裸 location。

### 9.5 setup / skill（M3）

```bash
arcane-fvtt setup --json
arcane-fvtt skill list [--json] [--offline]
arcane-fvtt skill pull --out <dir> [--revision <n>] [--offline] [--update] [--skills-base-url <url>]
```

- 根 URL：`--skills-base-url` > `ARCANE_CLI_SKILLS_BASE_URL` > region 默认（`ARCANE_REGION` = `cn`(默认)|`intl`；cn `https://arcane-package.oss-cn-beijing.aliyuncs.com/desktop/arcane-desk/cli-skills`，intl `https://dl.arcanedesk.app/desktop/arcane-desk-intl/cli-skills`）。仅 HTTPS；精确 loopback（`127.0.0.1`/`localhost`/`[::1]`）允许 http 供联调。禁 redirect，15s 超时。
- 远端布局：`latest.json = { schemaVersion:1, revision }`；`<rev>/manifest.json = { schemaVersion:1, revision, minCliVersion, bundle:{ path:"bundle.tar.gz", sha256, size }, files:[{path, sha256}] }`；`<rev>/bundle.tar.gz` 为 `packages/fvtt-cli/skills` 全量（含 `bundle.json`）。
- 上限：pointer ≤ 64 KiB、manifest ≤ 1 MiB、bundle ≤ 16 MiB、条目 ≤ 2000、解压总量 ≤ 64 MiB；tar 路径必须相对、无 `..`、无绝对路径、拒绝 symlink/hardlink；逐文件 SHA256 对 manifest。
- `skill pull`：默认联网，无自动回退；`--offline` 只用 npm baseline（`dist/skills-baseline/` 内的 manifest + bundle，由构建/发布脚本生成并随包分发），`--revision` 与 baseline 不一致 → `REVISION_MISMATCH`；`--out` 必须不存在或为空目录，`--update` 仅覆盖含有效 `.arcane-skill-manifest.json` 的目录（拒绝降级与无关文件）；全部校验在 staging 目录完成后 rename；目录 0700、文件 0600；输出完整树 + `.arcane-skill-manifest.json`。`minCliVersion > cli.version` → `CAPABILITY_UNAVAILABLE`。
- `setup --json`：`{ ok:true, cli:{version,node}, cdp:{reachable,tabs,foundry,mtcompat}, skills:{source, latestRevision|null, bundledRevision, minCliVersion, pullAllowed}, next:{pull, doctor} }`；网络失败不报错，`latestRevision:null, pullAllowed:false, reason`。不输出 `installedRevision`。
- `skill list`：列出 6 个 skill `{ name, description, requiresCli, revision }`（来自 baseline manifest）。
- 发布脚本 `scripts/publish-cli-skills.mjs --region cn|intl [--dry-run]`：revision 取 `skills/bundle.json`（单调，必须 > 远端 latest），生成 tar.gz 与 manifest，上传不可变对象后 HEAD 验收，再切 `latest.json`；`minCliVersion` 来自 `skills/bundle.json`，是显式最低兼容版本，只要求是合法三段版本且不高于当前构建/发布 CLI 版本（相等也合法）。CLI 发布新版本时可以继续构建和使用满足最低版本的旧 bundle，不需要 bump bundle revision 或提高 `minCliVersion`。可复用 `apps/desktop/scripts/publish-release.mjs` 的纯函数（脚本内跨包 import 允许，运行时禁止）。

## 10. 测试与接线

- `package.json`：`"test": "npm run build && vitest run"`；devDependencies 增加 `ws`；M3 再把 `skills/` 与 `dist/skills-baseline/` 加入 `files`。
- `tsconfig.build.json`：`exclude: ["src/**/*.test.ts", "src/testing/**"]`。
- 端到端测试一律 `withFakeCdp([...], server => runCli([...], { port: server.port, cwd }))`，断言 `code/stdout/json`、artifact 文件内容与权限、`stdout.length ≤ 32 KiB`、stdout 不含 `readState`/`preparationId`/base64。
- 纯函数（profile/urlDigest/canonicalJson/投影/围栏判定）直接单测。
- Foundry 回归：既有 `foundry-runtime.test.ts` 原样通过；`typecheck` 覆盖全部 `src/**/*.ts`。
- CI 只跑 fake CDP；真实部署验收手动。

## 11. M0 探针结论（2026-12-08，本机全栈 `~/mt-local` + 生产静态 GET）

环境：本机 ArcaneVTT 全栈 `https://mtlocal.internal:30002/user-files/compat`（与线上同构，开发/验收真源），账号 `spike-gm`（GM），浏览器 headless Chrome + playwright，登录方式同 compat stage 门（Keycloak password grant → `sessionStorage["mt.session"]`）。探针脚本与原始报告在 `/tmp/mtcompat-probe/`（不入仓）。

| 探针 | 结论 | 证据 |
|---|---|---|
| 1 `navigateToLobby` 部署 | ✅ 本机栈与生产均已具备 | 两处 `agent-runtime.js` 都是 `mt-agent-runtime v0.12.1 / protocolVersion 5`，含 `navigateToLobby`、`pageEval`、lobby actions；`play-exit.mjs` 200 且含 `navigateToLobby`；实跑 play → lobby，1166 ms 后 lobby 的 auth/service 就绪，`__MT_PLAY_EXIT__.version = 1` |
| 2 plan 稳定性 | ✅ 两次 inspect 的 `plan` 字节级一致 | module 与 world 各 inspect 两次（间隔 1.5 s），`canonicalJson(plan)` 的 SHA256 相同；`preparationId` 两次不同；plan 内唯一时间类字段是 `file.lastModified`（文件 mtime，同一未改动文件稳定）。`planSha256` 只算 `plan`、不输出 `preparationId` 的设计成立 |
| 3 图片上传通道 | ✅ 登录会话下通道在位 | `worldInfo().capabilities.imageUploadEntryAvailable === true`，`typeof FilePicker.upload === "function"`，`__MT_AUTH__.accessToken` 在位（只记录布尔）。P1 图片路径可行，但真实上传仍未验收 |

其他事实：

- lobby 服务：`version 6 / apiVersion 6`，`dispatch` 与 11 个 typed 方法齐全；`lobbyRulesetsList` 不在服务对象上，`import("./rulesets.mjs")` 回退可用（返回 `2014/2024/coc7`）。`lobbyCampaignsList` 返回 `{campaigns,total,limit,nextCursor}`。
- play 就绪（带 ruleset 的战役）约 5.5 s；`worldInfo.world.id` 即 campaign id。
- 无 ruleset 的老战役 play 页启动失败：`#mt-boot-fatal` 覆盖层显示 `错误代码：RULESET_REQUIRED`，`__MT_READY__` 永不置位——已写入 §6 的启动失败探测。
- 漂移：仓内 `apps/desktop/runtime/mt-agent-runtime.js` 为 v0.10.0 / protocolVersion 4，部署版为 v0.12.1 / 5；生产文件为 minified（254 KB vs 546 KB），印证"句柄在位时注入委托、不序列化源体"。FakeCdpServer 的 play 夹具装载仓内副本；M4 真实验收若发现 action 契约差异，以部署版回填。
- 真实验收可用的测试战役：`6ae0c0808a74a4941ed4ef18`（"T7-内容库 验收"，ruleset 2024，owner spike-gm）。

## 12. Lobby 真实返回形状（2026-12-08 本机栈只读探针，M2 投影与 fake 服务桩依据）

- `lobbyPacksList {cursor?, limit?, moduleId?}` → `{ revision: "<sha256 hex>", modules: [{ moduleId, title, packs: [{ packId, moduleId, name, label, type, version, entryCount, importedAt, bookId, … }] }], packCount, total, limit, nextCursor }`。`limit` 作用于 module 分页；`revision` 是合集库读模型指纹（字符串）。
- `lobbyPackRead { packId, query?, cursor?, limit? }` → `{ pack: {…同上}, revision, entries: [{ id, name, type, img, level?, … }], nextCursor, total, query, limit }`。**服务端不夹 limit（传 51 返回 51 条）**，CLI 必须把 `--limit` 夹到 1..50。条目带长 `img` URL，stdout 投影只保留 `{id, name, type, level?}`，完整条目走 `--out`。
- `lobbyCampaignPacksGet { campaignId, cursor?, limit?, includeBuiltins? }` → `{ campaign: { id, name, ruleset, owner, playUrl }, ruleset, revision: "<sha>", packsRev, enabledSources, selectedCount, missingCount, refs: [], refTotal, refLimit, nextRefCursor, builtins, books, srdApplicable, hint }`。`expectedRevision` 对应 `revision`。
- `lobbyCampaignPacksUpdate { campaignId, expectedRevision, add?, remove?, enabledSourcesPatch? }`：revision 不符 → 抛 `REVISION_MISMATCH`（"已拒绝写入（零写入）"）。
- `lobbyPacksDeletePreview { packIds, expectedRevision?, campaignCursor?, campaignLimit? }` → `{ revision, packs: [{ packId, exists, label, moduleId, entryCount, batchCount, … }], missing: [], affectedCampaigns: [{ id, name }], affectedCampaignCount, campaignCursor, campaignLimit, nextCampaignCursor, assetCount, assets: { count, batchCount }, totals: { packs, entries, batches, campaigns, assets }, worldSnapshots }`；`expectedRevision` 不符 → 抛 `REVISION_MISMATCH`。
- `lobbyPacksDelete { packIds, expectedRevision }`：服务先比库 revision，不符抛 `REVISION_MISMATCH`。
- `lobbyImportStatus { jobId }` 未知任务 → 抛 `JOB_NOT_FOUND`；终态快照含 `report/failures(≤50)/warnings(≤50)/error/elapsedMs`，`failures` 在 status 层被服务裁到 50，完整失败列表以 `report` 为准。
- `lobbyCampaignsList { cursor?, limit? }` → `{ campaigns: [{ id, name, ruleset, owner, playUrl }], total, limit, nextCursor }`。
- 2000 条合集 ZIP（677 KB）inspect 约 330 ms，两次 `plan` 一致，`totals.entries = 2000`。

## 13. M4 真实环境验收记录（2026-12-08，本机全栈 + 真实 headless Chrome 155 / CDP 9333）

方式：真实 Chrome 开 CDP 9333，用 `Page.addScriptToEvaluateOnNewDocument` 注入 password-grant 会话（含 refresh token），CLI 以子进程无状态接入；受信通过 `ARCANE_FVTT_PROFILE_OVERRIDES`。页面 runtime 为部署版 v0.12.1 / protocolVersion 5，lobby service apiVersion 6。

| 验收项 | 结果 | 要点 |
|---|---|---|
| `tabs` / `doctor` / `wait-ready` | ✅ | play 返回 runtime/world/user/capabilities；lobby 返回 auth/runtime/service/protocolVersion/fileInput；auth 页 → `LOGIN_REQUIRED` |
| `world-info` / `static-context` / `play-context` / `content-search` | ✅ | 投影与合同一致；`battle-context` 无战斗时透传 `NO_ACTIVE_COMBAT` |
| `actor-read --state-out → actor-edit --read-state` | ✅ | 真实改名 completed + verification；字段被并发修改后 `READ_REF_STALE` 零写；已恢复原名 |
| `conditions-set`（prep） | ✅ | prone 置位/撤销各一次，回执含 before/after |
| `image-apply`（本地图片上传） | ✅ | upload-only 64×64 PNG → 真实 OSS URL；应用到角色后 `img` 为新 URL；用 `dataPath` 恢复原头像；伪图片 → `INPUT_INVALID`，截断 PNG → `IMAGE_DECODE_FAILED`（零上传），越界 → `FILE_OUTSIDE_FENCE`，带 query 的 dataPath → `INPUT_INVALID` |
| `scene-import`（地图导入） | ✅ | 纯图片 create（name + grid）→ 场景 256×256 / grid 64 / 5ft / 底图 OSS URL；`--read-state` update 换底图；陈旧 readState → `READ_REF_STALE`；UVTT create → 4 面墙 + 内嵌图上传；两个验收场景已删除 |
| `page-eval`（只读脚本） | ✅ | completed，`accessToken` 被脱敏为 `[REDACTED]`，`--out` 落完整 receipt；无 `--yes` → `INPUT_INVALID`；`login` → `LOGIN_REQUIRED`；`debug-eval` → `UNSUPPORTED_ON_MTCOMPAT(alternatives: page-eval)` |
| `lobby-rulesets` / `lobby-campaigns` | ✅ | 2014/2024/coc7；战役分页 `{campaigns,total,limit,nextCursor}`（注意：服务按创建升序分页，新战役在最后一页） |
| 世界导入 dry-run → `--yes --expected-plan-sha256 --wait` | ✅ | dry-run 落完整 plan + planSha256；篡改哈希 → `PLAN_CHANGED` 零写；正式导入 succeeded；`--out` 落终态 report |
| `lobby-import-job` 跨进程 | ✅ | 新进程按 `jobId + expected-url-digest` 查到同一任务；错误 digest → `TARGET_CHANGED`；未知 → `JOB_NOT_FOUND` |
| 2000 条合集 dry-run | ✅ | 只输出计数（entries=2000）与 planSha256 |
| 合集导入 → `lobby-packs-read --pack-id` → `lobby-packs-delete` | ✅ | 条目页无 `img`、969 字节；delete dry-run 后 `--yes` 删除，库 revision 变化 |
| `lobby-campaign-packs-get/update` | ✅ | 陈旧 revision → `REVISION_MISMATCH` 零写；`--add` 后 revision 变化 |
| `lobby-return` → `navigate` 回 play → `wait-ready` | ✅ | play 原地导航到大厅并等 auth/service 就绪；回程需用 `--target-id` 指定原 tab（大厅另有 tab 时会歧义，CLI 如实报 `TARGET_UNAVAILABLE`）；页面启动窗口内 `wait-ready`/`navigate` 轮询到就绪 |

真实验收暴露并已修复的问题：`debug-eval` 路由顺序、auth 页 `LOGIN_REQUIRED` 提示、目标歧义误报 `CAPABILITY_UNAVAILABLE`、启动窗口内 runtime 未装载/`game` 未就位被当成致命错误、lobby 服务缺失时报泛化 `TARGET_TIMEOUT`。

漂移：仓内 runtime 0.10.0/4 与部署版 0.12.1/5 在本次用到的 action 上未观察到契约差异；无需回填 fake 页面。

已知限制：真实 `static-context` 单条动作约 460 字节，`--limit 100` 的真实页面可能触发 `OUTPUT_TOO_LARGE`（CLI 明确报错，Agent 应降到 50 或用 `--action-query` 缩小范围）；本次真实环境未覆盖 `execute-action` 的真实动作（验收战役场景无 token）。图片/地图导入的 Design 见 `image-upload-design.md`，已按 §10 在真实环境验收（2026-12-08）；上传到 OSS 的两张测试小图未单独清理。
