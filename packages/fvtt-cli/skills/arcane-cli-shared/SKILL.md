---
name: arcane-cli-shared
description: Arcane CLI（arcane-fvtt）的安装、连接、登录、profile、输出与文件交接、错误码和安全底线。任何要操作奥法地图（mtcompat）play/lobby 页面的任务都先读本 skill；它是其它 arcane-cli-* skill 的共同前置。
requires-cli: ">=0.1.0"
---

# Arcane CLI 公共规则

本 skill 是所有 `arcane-fvtt` 任务的入口：先用它确认 CLI 可用、页面已连接、当前 profile 正确，再进入具体业务 skill。

## 安装与自检

1. 确认命令可用：`arcane-fvtt --version`。版本低于 bundle 的 `minCliVersion` 时，`skill pull` 会以 `CAPABILITY_UNAVAILABLE` 拒绝，先升级 CLI。
2. 运行总体状态：

```bash
arcane-fvtt setup --json
```

`setup` 只检查 CLI、CDP 可达性和 skills 源，不替代 runtime 握手。它输出 `cli`、`cdp`、`skills`、`next`；`skills.pullAllowed` 为 `false` 时看 `skills.reason`，不要自行猜源地址。

3. 下载并校验完整 skill 树（默认联网，失败不回退）：

```bash
arcane-fvtt skill pull --out <skills-dir> [--revision <n>] [--update]
arcane-fvtt skill pull --out <skills-dir> --offline
```

`--offline` 只用 CLI 包内的 baseline。`--update` 只覆盖带有效 `.arcane-skill-manifest.json` 的目录，拒绝降级和无关文件。拉取成功后由调用方把整棵树复制到自己的 skill 空间；CLI 不写任何 Agent 私有目录。

4. 查看 bundle 内容：

```bash
arcane-fvtt skill list [--json]
```

## 连接与页面档位

```bash
arcane-fvtt tabs
arcane-fvtt doctor --target-url <page-url>
arcane-fvtt wait-ready --target-url <page-url> [--timeout <s>] [--interval <ms>]
```

- `tabs` 的每项含 `profile`（`foundry`/`mtcompat`/`null`）、`page`（`game`/`join`/`play`/`lobby`/`auth`/`other`）和 `trusted`。
- mtcompat 只认受信 origin 上的 `play.html`、`lobby.html`、`/auth/**`；其它页面按 Foundry 处理。
- `--profile auto|foundry|mtcompat` 是期望过滤器，不是授权。显式声明 `mtcompat` 但页面不是受信 mtcompat 时返回 `PROFILE_MISMATCH`。
- `--target-id <id>` 精确选 tab；`--target-url <url>` 按 origin（或 origin+pathname）选；多于一个候选时 CLI 不会替你选第一个，用 tab id 消歧。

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

## 写操作与确认

- 任何写入、取消、导航命令都必须显式 `--yes`；缺失时返回 `INPUT_INVALID`（"requires --yes after user confirmation"）。
- 写前先做只读读取或 `--dry-run`，把真实的变更摘要（目标、数量、revision、planSha256、将新增/删除的项）展示给用户；用户确认后才加 `--yes`。
- `--yes` 只是 CLI 的参数，不是用户确认本身。不能因为上一次同意过就自动继续下一次写入。
- `--dry-run` 只用于有真实 inspect/preview 语义的命令；它不做写入。
- `requestId` 必须由调用方生成并保留，格式 `/^[A-Za-z0-9._-]{8,128}$/`；同一逻辑写入的核对与重试判断以它为准。
- 写调用已 dispatch 后结果不确定时返回 `retry:false` 和 `JOB_INDETERMINATE`。此时不要自动重放、不要换命令重试；先读取新状态或按 action 自身能力对账。

## typed action 与 page-eval

- 优先使用 typed 命令。`page-eval` 是 Agent 显式选择的一等能力，用于诊断、维护和 typed 未覆盖的工作流：

```bash
arcane-fvtt page-eval --script @script.js --yes [--target-url <play-url>] [--out result.json]
```

- `--script` 只接受 `@file.js` 或 `@-`；脚本可能产生副作用时，先向用户说明并取得确认。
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
| `UNSUPPORTED_ON_MTCOMPAT` | Foundry-only 命令用在 mtcompat | 看 `alternatives`，改用对应 typed 命令；不要静默改写参数 |
| `OUTPUT_TOO_LARGE` | stdout 超过 32 KiB 且没有 `--out` | 用 `--out <file>` 重跑原命令，不截断后继续 |
| `OUTPUT_FILE_EXISTS` | artifact 或安装目录已存在/非空 | 换唯一文件名；安装用 `--update` 且目标必须是 CLI 管理的目录 |
| `TARGET_UNAVAILABLE` | 没有或不止一个匹配页面 | 用 `tabs` 看清候选，再用 `--target-id`/完整 `--target-url` 选择 |
| `TARGET_CHANGED` | 导航或执行后页面已不是受信目标 | 停手重新 `tabs`/`doctor`，不要继续派发业务 action |
| `TARGET_TIMEOUT` | 等待页面就绪超时 | 读取页面错误覆盖层；启动失败不是超时，按 `RULESET_REQUIRED` 等码处理 |
| `PROFILE_MISMATCH` | 选中的页面与期望 profile 不符 | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `RULESET_REQUIRED` | 战役没有规则集，play 页启动失败（`#mt-boot-fatal`） | 让用户在大厅为战役选择规则集；不要重试或当超时 |
| `READ_REF_INVALID` / `READ_REF_STALE` | readState 缺失、与目标不一致或已过期 | 重新读取目标生成新的 `--state-out`，不要改旧文件凑用 |
| `WORLD_CHANGED` | readState 的世界与当前世界不一致 | 重新读取；不要跨世界复用 readState |
| `INPUT_INVALID` | 参数、路径、requestId、`--json` 或 `--yes` 不合法 | 修正参数；不要用 `page-eval` 绕过输入校验 |
| `ACTION_FORBIDDEN` | 页面拒绝（例如非 GM 写操作） | 换 GM 账号或只做只读；不要重放写调用 |

页面 runtime 返回的其它 `CODE` 会原样透传（如 `ACTOR_NOT_FOUND`、`CONDITION_UNSUPPORTED`、`ACTION_REFERENCE_UNKNOWN`），按消息修正输入，不要折叠成泛化异常。