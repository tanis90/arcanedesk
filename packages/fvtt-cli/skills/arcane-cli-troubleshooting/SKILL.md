---
name: arcane-cli-troubleshooting
description: arcanedesk-cli（兼容别名 arcane-fvtt）的排障手册，覆盖标准 Foundry 游戏页（/game，profile=foundry）与奥法地图 mtcompat 页面：登录、profile/目标选择、能力缺失、页面启动失败、indeterminate、revision/plan 冲突、文件与输出限制、skills 下载失败。当命令报错、页面找不到、结果不确定，或用户问“为什么 CLI 连不上/不能写”时使用。先读 arcane-cli-shared。
requires-cli: ">=0.3.1"
---

# 排障

支持标准 Foundry 游戏页（`/game`，`profile=foundry`）与奥法地图受信 `play.html`/`lobby.html`（`profile=mtcompat`）双端；`scene-import`、`navigate` 与大厅命令仅 `mtcompat` 提供。命令名以 `arcanedesk-cli` 为主，`arcane-fvtt` 是兼容别名，两者等价。

先收集事实，再下结论。不要用 `page-eval` 或重复写命令掩盖错误。

## 固定诊断顺序

```bash
arcanedesk-cli setup --json
arcanedesk-cli tabs
arcanedesk-cli doctor --target-url <page-url>
arcanedesk-cli wait-ready --target-url <page-url> [--timeout <s>]
arcanedesk-cli world-info [--target-url <page-url>]
```

- `setup`：看 CLI 版本、CDP 是否可达、skills 源是否可读。`cdp.reachable:false` 是 CDP 端点问题，不是页面业务错误。
- `tabs`：看每个 page 的 `profile`/`page`/`trusted`/`debuggable`。标准 Foundry 页面的 `profile` 是 `foundry`、`page` 是 `game`；奥法地图受信 `play.html`/`lobby.html` 是 `mtcompat`/`play` 或 `lobby`。没有匹配项或多于一个匹配项时，用 `--target-id` 或完整 `--target-url` 消歧。
- `doctor`：play/game 页看 runtime/world/system/user/ready/capabilities；lobby 看 auth/runtime/service/protocolVersion/fileInput；auth 档返回 `LOGIN_REQUIRED`。`doctor` 不要求 GM。
- `wait-ready`：play/game 页按 runtime 握手与 `ready/world/user` 判断；lobby 按 auth + service + 所需方法判断。GM 不是 readiness。
- `world-info`：只读；用于核对 origin、world id、用户和模块计数。

## 常见故障

### `LOGIN_REQUIRED`

- 页面在 `/auth/**` 或 play/lobby 未登录。让用户在浏览器里自己完成登录，然后重跑 `doctor`/`wait-ready`。
- 不收账号、密码、验证码、token；不要读或输出 `sessionStorage`。`login` 在 mtcompat 上不代填表单。

### `TARGET_UNAVAILABLE` / `PROFILE_MISMATCH` / `TARGET_CHANGED`

- 0 个候选：先 `tabs` 看有没有受信 play/lobby（`mtcompat`）或 Foundry `/game` 页；必要时用 `navigate --url <trusted-url> --yes` 打开（`navigate` 仅 `mtcompat` 提供，标准 Foundry 上改用页面自身入口）。
- 多个候选：CLI 不选第一个。用 `tabs` 的 `id` 加 `--target-id`，或用 origin+pathname 完整的 `--target-url`。
- `PROFILE_MISMATCH`：`--profile mtcompat` 只对受信 origin 生效，`--profile foundry` 只对标准 `/game` 生效；核对 `tabs` 的 `profile` 与 `trusted`。overrides 只用于联调，不要用它给非受信站点授权。
- `TARGET_CHANGED`：导航/重定向后最终页面不是受信目标。停手重新 `tabs`/`doctor`，不要继续派发业务 action；也不要用 `page-eval` 改 `location` 绕过。

### `CAPABILITY_UNAVAILABLE`

- 页面没有 runtime 源/句柄、协议版本过低、world 未就绪，或大厅服务缺方法/版本不足。
- 让用户更新或重开前端；记录 `doctor`/`setup` 里的版本与能力。不要猜 action 名，也不要把未知错误折叠成成功。
- CLI 版本低于 skills 的 `minCliVersion` 时同样返回该码：升级 `arcanedesk-cli` 后重试。
- 在标准 Foundry（`/game`）上调用 `mtcompat`-only 命令（如 `scene-import`、`navigate`、大厅命令）也会失败；改用 `scene-apply` 或页面自身入口。

### `RULESET_REQUIRED` / mtcompat play 启动失败

- 仅 mtcompat 适用；标准 Foundry 的 `/game` 不会返回此码。页面 `#mt-boot-fatal` 覆盖层会给出错误码（例如 `RULESET_REQUIRED`），`__MT_READY__` 永远不会置位。这不是超时，不要重试等待。
- 让用户在大厅为战役选择规则集，再重新打开 play 页并 `doctor`/`wait-ready`。
- 不要把启动失败当成 `TARGET_TIMEOUT`，也不要反复 `navigate`。

### `JOB_INDETERMINATE`（结果不确定）

- 写入或取消已经在页面 dispatch，但超时、导航、上下文丢失或回执丢失。`retry` 恒为 `false`。
- 先读新状态对账：`actor-read`/`play-context`/`lobby-import-job --action status`/`lobby-campaign-packs-get`/`lobby-packs-read` 等。按 action 自身能力判断是否已生效。
- 绝不自动重放同一写命令，不换 `page-eval` 偷偷重试。需要再次写入时，向用户说明风险并重新确认。

### `REVISION_MISMATCH` / `PLAN_CHANGED`

- `REVISION_MISMATCH`：读取后目标状态变了，或安装目录 revision 冲突/降级。重新读取并展示新 revision，让用户决定；不自动覆盖、不强行降级。
- `PLAN_CHANGED`：正式导入重新 inspect 的 plan 哈希与确认时不同，`jobStarted:false`，零写入。重新 `--dry-run`，展示新 `planSha256`，重新取得确认。
- `expectedRevision`/`expectedPlanSha256` 是调用方回传的指纹，不是后端 CAS；不要承诺跨客户端绝对无冲突。

### `OUTPUT_TOO_LARGE` / `OUTPUT_FILE_EXISTS`

- stdout envelope 上限 32 KiB。读取、dry-run、context、report 超限时用 `--out <file>` 重跑原命令，不截断、不丢字段继续。
- artifact 默认拒绝覆盖（含符号链接）。换唯一文件名；父目录必须已存在。readState 用新的 `--state-out`，不要覆盖旧文件造成混用。
- 不 `cat` 完整 readState/plan/report/ZIP；需要核对时看计数、哈希和分页游标。

### 文件与路径

- `FILE_OUTSIDE_FENCE`：导入文件必须在 cwd 或显式 `--allow-root` 内；不要扩大成整盘信任。
- `FILE_NOT_FOUND`/`FILE_NOT_REGULAR`/`FILE_EMPTY`/`FILE_CHANGED`：核对路径、普通文件、非空，以及读取期间是否被改动。重新选择稳定文件，不要复制半途文件凑用。
- 本地路径在错误信息里会被脱敏为 `[path]`；不要要求 CLI 回显 realpath。

### skills 下载

- `setup` 网络失败不报错：`latestRevision:null`、`pullAllowed:false`、`reason`。按 reason 检查网络/源，不要手改 revision。
- `skill pull` 默认联网，失败不回退；需要离线时显式 `--offline`（只使用随包 baseline）。`--revision` 与 baseline 不一致返回 `REVISION_MISMATCH`。
- 损坏 bundle、大小/条目越界、逐文件 SHA256 不符都会 fail closed，旧目录保留。不要手工解压或跳过校验。

## 何时用 page-eval

只在 typed 命令覆盖不到、需要读取页面事实或做维护时显式使用：

```bash
arcanedesk-cli page-eval --script-file diagnose.js --yes [--target-url <page-url>] [--out <result.json>]
```

标准 Foundry（`/game`）与 mtcompat `play.html` 上都可用。先说明脚本目的与副作用；脚本经 `--script-file`（PowerShell 安全）或 `@file.js`/`@-` 传入，不写日志、不带凭证。它不能作为失败命令的自动重试通道；dispatch 后不确定同样是 `JOB_INDETERMINATE` + `retry:false`。

## 错误速查

| code | 首要动作 |
|---|---|
| `LOGIN_REQUIRED` | 用户自行登录 → `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 核对/升级前端与 CLI；不猜命令 |
| `REVISION_MISMATCH` | 重读目标，展示新 revision，让用户决定 |
| `PLAN_CHANGED` | 零写入；重新 dry-run 并重新确认 |
| `JOB_INDETERMINATE` | 读状态对账；不自动重放，`retry:false` |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑，不截断 |
| `OUTPUT_FILE_EXISTS` | 换唯一文件名；`--update` 仅用于 CLI 管理的目录 |
| `TARGET_UNAVAILABLE` / `TARGET_CHANGED` / `TARGET_TIMEOUT` | `tabs` + `doctor`，重新选目标 |
| `PROFILE_MISMATCH` | 核对 `--profile` 与 `tabs.profile/page/trusted` |
| `RULESET_REQUIRED` | 大厅选规则集，重新打开 play |
| `READ_REF_INVALID` / `READ_REF_STALE` / `WORLD_CHANGED` | 重新 `--state-out`，不跨世界/版本复用 |
| `INPUT_INVALID` | 修正参数、路径、requestId、`--yes` |
| `ACTION_FORBIDDEN` | 非 GM 写操作；换 GM 或只读 |

## 本地 Foundry 目录故障（不经 CDP）

`Config/options.json` 端口冲突（多实例 `--dataPath`）、`Data/modules/` 双层嵌套 `invalidLocal` 目录、离线 `.zip` 世界包都属本地文件系统运维，不是 CLI/CDP 错误：见 `arcane-cli-fvtt-ops`。

---

<!-- target adapter: cli -->

## 领域速查

- 先跑 `setup`/`tabs`/`doctor`/`wait-ready`/`world-info` 收集事实，不猜。
- 本地 Foundry 文件系统问题（`options.json`、`Data/modules`、`.zip` 世界包）转 `arcane-cli-fvtt-ops`。
- CLI 命令名以 `arcanedesk-cli` 为主；`arcane-fvtt` 是等价别名。
