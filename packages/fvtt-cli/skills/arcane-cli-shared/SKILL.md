---
name: arcane-cli-shared
description: ArcaneDesk CLI（arcanedesk-cli，兼容别名 arcane-fvtt）的安装、连接、登录、profile、输出与文件交接、错误码和安全底线。任何要操作标准 Foundry 游戏页（/game，profile=foundry）或奥法地图 mtcompat 页面（play.html/lobby.html，profile=mtcompat）的任务都先读本 skill；它是其它 arcane-cli-* skill 的共同前置。
requires-cli: ">=0.4.0"
---

# Arcane CLI 公共规则

本 skill 汇总 `arcanedesk-cli`（兼容别名 `arcane-fvtt`）的连接、PowerShell 参数约定、零摩擦交接与错误码。**目标 URL/端口已就绪（如已设 `ARCANE_FVTT_TARGET_URL` / `ARCANE_FVTT_CDP_PORT`）时，直接执行领域业务命令，不需要每次先跑 `--version`、`setup --json`、`tabs`、`doctor`、`wait-ready`。** 仅在首次安装或业务命令报连接/能力错误时跑下方诊断。

## 安装与按需自检（仅首次或报错时运行）

1. 确认命令可用：`arcanedesk-cli --version`。版本低于 bundle 的 `minCliVersion` 时，`skill pull` 会以 `CAPABILITY_UNAVAILABLE` 拒绝，先升级 CLI。
2. 运行总体状态：

```bash
arcanedesk-cli setup --json
```

`setup` 只检查 CLI、CDP 可达性和 skills 源，不替代 runtime 握手。它输出 `cli`、`cdp`、`skills`、`next`；`skills.pullAllowed` 为 `false` 时看 `skills.reason`，不要自行猜源地址。

3. 下载并校验完整 skill 树（默认联网，失败不回退）：

```bash
arcanedesk-cli skill pull --out <skills-dir> [--revision <n>] [--update]
arcanedesk-cli skill pull --out <skills-dir> --offline
```

`--offline` 只用 CLI 包内的 baseline。`--update` 只覆盖带有效 `.arcane-skill-manifest.json` 的目录，拒绝降级和无关文件。拉取成功后由调用方把整棵树复制到自己的 skill 空间；CLI 不写任何 Agent 私有目录。

4. 查看 bundle 内容：

```bash
arcanedesk-cli skill list [--json]
```

## 连接与页面档位

```bash
arcanedesk-cli tabs
arcanedesk-cli doctor --target-url <page-url>
arcanedesk-cli wait-ready --target-url <page-url> [--timeout <s>] [--interval <ms>]
```

- 支持标准 Foundry 游戏页（`/game`，`profile=foundry`）与奥法地图受信 `play.html`/`lobby.html`（`profile=mtcompat`）双端。标准 Foundry 上 `content-search`、`compendium-browse`、`advancement-plan`、`content-5e-fetch`、`monster-import`、`dsl-compile`、`pack-build`、`actor-read/create/edit/grant-items/advance`、`scene-read/apply`、`conditions-set`、`image-apply`、`static-context`、`play-context`、`execute-action`、`execute-turn`、`page-eval`、`builder-source-attach` 等命令均可用；**`scene-import`、`navigate` 与大厅命令仅 `mtcompat` 提供**（标准 Foundry 上不可用）。
- `tabs` 的每项含 `profile`（`foundry`/`mtcompat`/`null`）、`page`（`game`/`join`/`play`/`lobby`/`auth`/`other`）和 `trusted`。
- mtcompat 只认受信 origin 上的 `play.html`、`lobby.html`、`/auth/**`；其它页面按 Foundry（`/game` 等）处理。
- `--profile auto|foundry|mtcompat` 是期望过滤器，不是授权。显式声明 `mtcompat` 但页面不是受信 mtcompat 时返回 `PROFILE_MISMATCH`；显式声明 `foundry` 但页面不是 Foundry 游戏页同样返回 `PROFILE_MISMATCH`。
- `--target-id <id>` 精确选 tab；`--target-url <url>` 按 origin（或 origin+pathname）选；多于一个候选时 CLI 不会替你选第一个，用 tab id 消歧。

### PowerShell 安全语法（关键）

**始终优先用 `--json-file payload.json` 与 `--script-file script.js`。**

- Windows PowerShell 中 `--json @file.json` / `--script @script.js` 的 `@file` 会被当成数组 splatting 语法报错。请改用 `--json-file payload.json`、`--script-file script.js`（CLI 已为每个 `--json`/`--script` 命令加了 quoting-safe 别名）。
- `--include` 等逗号列表在 PowerShell 里要加引号：`--include "items,prototypeToken"`。
- 复杂 JSON 用文件：`Set-Content payload.json -Encoding utf8 '{ ... }'`（或直接写文件），再 `--json-file payload.json`；不要在内联命令行拼带引号的 JSON。
- `page-eval` 的脚本是异步函数体（允许顶层 `await`，用 `return` 返回值）；写到 `script.js` 后用 `--script-file script.js`。
- 命令示例里的 `<page-url>` 用 `--target-url` 或省略（自动按唯一匹配选页）。

## 零摩擦：`readRef`、`--request-id`、`--yes`

- **`readRef`**：`actor-read` / `scene-read` 会自动把 `readState` 缓存在页面内存（`globalThis.__ARCANE_CLI_READ_REFS__`）并返回一个短 `readRef`。随后的 `actor-edit` / `actor-grant-items` / `actor-advance` / `scene-apply` / `scene-import(update)` 可以直接传 `--read-ref <ref>`，**或在刚读过目标后省略 `--read-state`/`--read-ref`**（CLI 自动复用该页最近一次匹配的读取）。不需要先把 readState 落盘。需要落盘备份时再用 `--state-out <file>` → `--read-state <file>`。
- **`--request-id`**：写命令的 `--request-id` 会**自动生成**（`arcanedesk-<uuid>`）；你只在需要跨调用对账/重试判定时显式传。格式 `/^[A-Za-z0-9._-]{8,128}$/`。
- **`--yes`**：非交互执行标志。**当用户的请求已经明确时，直接带 `--yes` 端到端执行，不要每一步停下来要人类再次确认。** `--yes` 是命令参数，表示“按用户已给出的意图执行”；写入范围超出用户原话（例如删除/批量替换）时才展示摘要。
- `--dry-run` 只用于有真实 inspect/preview 语义的命令（如 `lobby-import-start`、`lobby-campaign-packs-update`、`lobby-packs-delete`、`builder-source-attach`），不做写入。

## `--json` / 文件参数约定

- `--json <json>` 接受内联 JSON、`@file.json` 或 `@-`（stdin）；**PowerShell 下改用 `--json-file <path>`**（等价且免引号）。
- `--script <@file.js|@->`，**PowerShell 下改用 `--script-file <path>`**。
- `--actions-file <path>`、`--input-file <path>` 同理。

## 登录

- `/auth/**` 或未登录的 play 页面返回 `LOGIN_REQUIRED`。让用户在浏览器里自己完成登录，然后重新 `doctor`/`wait-ready`。
- 不接收、不复述、不记录账号、密码、验证码、token 或 `sessionStorage` 内容。不要把 `__MT_AUTH__` 的值写进对话。
- `login` 在 mtcompat 上不代填表单；它是 `LOGIN_REQUIRED` 的提示路径，不是自动登录器。

## 输出与文件交接

- 成功：`{"ok":true,"data":…}`；失败：`{"ok":false,"error":{"code","message","details","retry"?}}`。stdout 上限 32 KiB。
- stdout 默认只给摘要、计数、哈希、游标和小回执。完整 plan、report、context、readState 用 `--out <file>` 落盘，stdout 返回 `artifact`。
- `--state-out <file>` 只用于完整 `readState`；`--read-state <file>` 只接收文件路径，不要把 readState 内容复制进对话。
- artifact 默认拒绝覆盖已有文件（`OUTPUT_FILE_EXISTS`），需要唯一文件名；父目录必须已存在。
- 不 `cat`、不 `Read`、不展开完整 readState、plan、report、ZIP 字节、图片 base64 或 token。需要核对时看计数、哈希、`query` 抽查和分页游标。
- 大合集（例如 2000 条）默认只看 `entryCount`/分页总数，用 `query` 抽样；每次最多 50 条，不要默认遍历全部页。
- 文件只输出调用方传入的路径形式，CLI 不回显 realpath；其它文本中的本地路径会被脱敏为 `[path]`。

## 写入与不确定结果

- 写调用 dispatch 后结果不确定时返回 `retry:false` 和 `JOB_INDETERMINATE`。此时不要自动重放、不要换命令重试；先读取新状态或按 action 自身能力对账。
- 写回执的 `durability:{status:"not-verified",verificationScope:"current-runtime"}` 表示当前页面 runtime 的终态已核实。常规创建/修改任务拿到 `completed` 回执（或一次轻量回读确认）即可直接收工汇报；**仅当用户明确要求验证“刷新页面后的持久化”时**，才用 `navigate --url <同一 URL> --yes` 重载页面读取（不要在普通任务末尾无故重载页面）。

## typed action 与 page-eval

- 优先使用 typed 命令。`page-eval` 是 Agent 显式选择的一等能力，用于诊断、维护和 typed 未覆盖的工作流：

```bash
arcanedesk-cli page-eval --script-file script.js --yes [--target-url <page-url>] [--out result.json]
```

- 不要把 `page-eval` 当成刚失败命令的自动重试通道，也不要要求任意 CDP 方法。
- 完整结果只经 `--out`；stdout 只看 `value/touched/missing` 投影。

## 错误与处置

| code | 含义 | 处置 |
|---|---|---|
| `LOGIN_REQUIRED` | 页面未登录或落在 auth 档 | 让用户在浏览器登录，再 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 页面 runtime/服务/版本/CLI 版本不足，或功能未验收 | 核对 `setup`、`doctor` 的版本与能力；升级后重试原只读检查，不猜命令 |
| `REVISION_MISMATCH` | 读取后目标 revision 已变化，或安装 revision 冲突/降级 | 重新读取目标状态，展示新 revision，再让用户决定 |
| `PLAN_CHANGED` | 正式导入重新 inspect 的 plan 与确认时的哈希不一致 | 零写入；重新 dry-run，展示新 planSha256 并重新确认 |
| `JOB_INDETERMINATE` | 写调用已在页面 dispatch，结果不确定 | 先读取新状态或查 Job；绝不自动重放，`retry` 恒为 `false` |
| `OUTPUT_TOO_LARGE` | stdout 超过 32 KiB 且没有 `--out` | 用 `--out <file>` 重跑原命令，不截断后继续 |
| `OUTPUT_FILE_EXISTS` | artifact 或安装目录已存在/非空 | 换唯一文件名；安装用 `--update` 且目标必须是 CLI 管理的目录 |
| `TARGET_UNAVAILABLE` | 没有或不止一个匹配页面 | 用 `tabs` 看清候选，再用 `--target-id`/完整 `--target-url` 选择 |
| `TARGET_CHANGED` | 导航或执行后页面已不是受信目标 | 停手重新 `tabs`/`doctor`，不要继续派发业务 action |
| `TARGET_TIMEOUT` | 等待页面就绪超时 | 读取页面错误覆盖层；启动失败不是超时，按 `RULESET_REQUIRED` 等码处理 |
| `PROFILE_MISMATCH` | 选中的页面与期望 profile 不符 | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `RULESET_REQUIRED` | 战役没有规则集，play 页启动失败（`#mt-boot-fatal`） | 让用户在大厅为战役选择规则集；不要重试或当超时 |
| `READ_REF_INVALID` / `READ_REF_STALE` | readState 缺失、与目标不一致或已过期 | 重新读取目标生成新的 readRef/readState，不要改旧文件凑用 |
| `WORLD_CHANGED` | readState 的世界与当前世界不一致 | 重新读取；不要跨世界复用 readState |
| `INPUT_INVALID` | 参数、路径、requestId、`--json` 或 `--yes` 不合法 | 修正参数；不要用 `page-eval` 绕过输入校验 |
| `ACTION_FORBIDDEN` | 页面拒绝（例如非 GM 写操作） | 换 GM 账号或只做只读；不要重放写调用 |

页面 runtime 返回的其它 `CODE` 会原样透传（如 `ACTOR_NOT_FOUND`、`CONDITION_UNSUPPORTED`、`ACTION_REFERENCE_UNKNOWN`），按消息修正输入，不要折叠成泛化异常。

---

<!-- target adapter: cli -->

## CLI 快速上手

- 目标页面已就绪时**直接调用对应领域命令**，无需前置 `--version` / `setup --json` / `doctor` / `wait-ready` 仪式；仅报错时按本 skill 自检。
- PowerShell 下始终用 `--json-file <path>` / `--script-file <path>`，不要用 `--json @file.json` / `--script @script.js`（`@` 会触发 splatting 报错）。
- `actor-read`/`scene-read` 返回 `readRef`，后续写入直接 `--read-ref <ref>` 或省略；`--request-id` 自动生成；用户请求明确时直接带 `--yes` 端到端执行。
