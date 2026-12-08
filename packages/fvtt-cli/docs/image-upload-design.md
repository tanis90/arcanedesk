# Arcane CLI 本地图片上传设计（image-apply P1）

状态：设计稿，待实现。上游：[`mtcompat-adaptation-plan.md`](./mtcompat-adaptation-plan.md) §6.2 / §6.4，接口合同见 [`mtcompat-contracts.md`](./mtcompat-contracts.md)。本文只覆盖 mtcompat 的本地图片字节上传与引用写入；Foundry 原生命令 `asset-upload`/`actor-set-image` 不变。

## 1. 目标与非目标

目标：

- 让 `image-apply` 以及所有接受 `image`/`changes.image`/`scene.background` 的 prep 写命令（`actor-create`、`actor-edit`、`scene-apply`）支持本地 `sourcePath`：校验 → Chromium 解码 → 页面固定上传适配器 → 把服务端返回的真实 URL 写进文档。
- 与 Desktop 的 `foundry_set_image`（`imageApply`）语义一致：上传即返回可复用的 `dataPath`；可 选作用于 Actor（头像 + prototype Token，可选同步已放置 Token）、Item（含嵌入 Item）、image 类型 JournalEntryPage。
- 字节永不进入 stdout/stderr/日志/命令行参数；模型只提供路径与 typed 参数。

非目标：

- 任意素材上传、GIF/SVG/其它格式；不提供 `asset-upload` 别名。
- 场景导入（Foundry scene JSON / UVTT）的 `sceneImport`——另一条链，复用本文适配器但不在本期范围。
- 不在 CLI 内实现图片解码；解码只由页面 Chromium 完成（与 Desktop 同构）。

## 2. 真实契约（实现以此为准）

- 页面 runtime（`apps/desktop/runtime/mt-agent-runtime.js`）：
  - `imageApply` 入参白名单 `["image", "targetUuid", "syncPlacedTokens", "world", "requestId"]`（约 :5512）；`sceneApply` 白名单 `["operation","sceneUuid","readState","scene","tokens","world","requestId"]`（约 :5276）。**顶层不收 `imageHash`**；`actorCreate`/`actorEdit` 只做 `writeInputGuard`，不校验顶层键。
  - `image` 对象形状 `{ dataPath, syncPlacedTokens?, upload? }`；`upload = { base64, hash, mimeType, extension }`，`extension ∈ {png,jpg,webp}` 且与 `mimeType` 严格对应，`hash` 为 64 位小写 hex，base64 字符集受限，长度 ≤ `4·ceil(32 MiB/3)`。
  - 上传通道探针 `imageUploadChannelAvailable() = typeof FilePicker.upload === "function" && !!__MT_AUTH__?.accessToken`；通道缺席 → `CAPABILITY_UNAVAILABLE`（dataPath-only）。`worldInfo.capabilities.imageUploadEntryAvailable` 是同一探针的只读面。
  - `prepUploadImage`：`new File([bytes], "<hash>.<ext>", {type})` → `FilePicker.upload("data","arcanedesk/assets", file, {overwrite:false}, {notify:false})`；以 `result.path ?? result.url` 为确认，相对地址按页面 origin 展开、剥 query/hash；`prepared.dataPath` 改指真实 URL。上传步骤进 `steps`（`upload-image`：`unknown → completed`）。
  - Actor 目标的 `imageApply` 内部复用 `actorEditData`（自取 readState）；无 `targetUuid` 即 upload-only，仍等 `upload-image` 完成才 `completed`，回执 `dataPath` 为真实 URL。
- Desktop（`apps/desktop/src/main/foundry-assets.js`、`agent-host.js`）：
  - `MAX_FOUNDRY_IMAGE_BYTES = 32 MiB`（方案里"10 MiB"已过时）。格式由**字节魔数**判定（PNG 签名 + `IHDR`、JPEG `FF D8 FF`、WebP `RIFF…WEBP` 且 RIFF 长度自洽），不看文件扩展名；`dataPath` 形状为 `arcanedesk/assets/<sha256>.<ext>`。
  - 解码 = 页面固定表达式：`fetch(data:<mime>;base64,…) → blob → createImageBitmap → {width,height} → bitmap.close()`，10 s 超时；失败 `IMAGE_DECODE_FAILED`。读取要求 size/mtime/realpath 在读取期间不变（`IMAGE_SOURCE_CHANGED`），固定分配 `stat.size + 1` 字节防增长。
  - `writeContent` 对所有写命令都加顶层 `imageHash`。结合上面的 runtime 白名单，Desktop 带本地图的 `imageApply`/`sceneApply` 在当前 runtime 上会被 `INPUT_INVALID: unsupported fields` 拒绝（仓内静态核对所得，未在真实环境复现）——CLI **不传** `imageHash`。

## 3. 流程

```text
image-apply --json @args --request-id <id> --yes [--allow-root <dir>]… [--out receipt.json]

 1. 参数校验：sourcePath | dataPath 二选一；targetUuid 形状；syncPlacedTokens 布尔
 2. 选 play 页 → MtPageClient.adoptRuntime() → worldInfo(requireGM:false)
      imageUploadEntryAvailable === false 且本次需要上传 → CAPABILITY_UNAVAILABLE（零读取、零写入）
    非 GM → ACTION_FORBIDDEN（写命令固定 requireGM:true）
 3. 文件围栏与读取（§5）：cwd 或 --allow-root 内的普通文件，realpath 双向，size/mtime 稳定，
    流式 SHA-256；格式由魔数判定；size ≤ 32 MiB
 4. 页面解码（§6）：固定表达式在页面 Chromium 里 createImageBitmap；失败 → IMAGE_DECODE_FAILED（零上传）
 5. 组装 runtime 入参：
      image = { dataPath: "arcanedesk/assets/<hash>.<ext>", syncPlacedTokens?,
                upload: { base64, hash, mimeType, extension } }
      imageApply: { image, targetUuid?, syncPlacedTokens?, world, requestId }
 6. dispatch（onDispatch 置位）→ typed receipt 归一（§7）
 7. stdout 投影 + 可选 --out 完整回执；不输出 base64/完整本地路径
```

复用点（同一适配器，CLI 在同一次调用内把 `sourcePath` 替换成上面的 `image` 形状）：

- `actor-create --json '{"…","image":{"sourcePath":"…"}}'`（无 readState；注入 world/requestId）
- `actor-edit --json '{"changes":{"image":{"sourcePath":"…","syncPlacedTokens":true}}}' --read-state <file>`
- `scene-apply --json '{"operation":"update","sceneUuid":"…","scene":{"background":{"sourcePath":"…"}}}' --read-state <file>`

`dataPath` 输入（本地无文件）：`{"dataPath":"arcanedesk/assets/<hash>.png"}` 或裸 HTTPS URL（无 query/hash，路径以 `.png/.jpg/.jpeg/.webp` 结尾）。CLI 在 dispatch 前用与 Desktop `validateDataImagePath` 相同的规则校验形状；不上传、不解码。

## 4. 命令面

| 命令 | 入参 | 说明 |
|---|---|---|
| `image-apply` | `--json {"sourcePath"\|"dataPath", "targetUuid"?, "syncPlacedTokens"?}`、`--request-id`、`--yes`、`--allow-root`、`--out`、`--timeout`（默认 60000） | 替换现有的 `CAPABILITY_UNAVAILABLE` 桩 |
| `actor-create` / `actor-edit` / `scene-apply` | 既有选项不变 | JSON 里出现 `sourcePath` 即走适配器 |

`--allow-root` 的语义与 `lobby-import-start` 相同（可重复，根不存在 fail closed）。`--request-id` 规则不变（`/^[A-Za-z0-9._-]{8,128}$/`）。

## 5. 文件围栏与上限

复用 `mt-lobby/file-fence.ts` 的围栏实现（抽成共享 `src/mt-play/file-fence.ts`，lobby 侧改为引用，行为不变），差异只有：

- 扩展名不限定、不参与判定；格式由字节决定（Desktop 同构）。文件名只用于回执摘要。
- 上限 32 MiB（`MAX_IMAGE_UPLOAD_BYTES`），空文件 → `FILE_EMPTY`，非普通文件 → `FILE_NOT_REGULAR`，越界 → `FILE_OUTSIDE_FENCE`，读取中变化 → `FILE_CHANGED`，魔数不符 → `INPUT_INVALID`（`details.reason = "IMAGE_FORMAT_INVALID"`）。
- 读取用 `open` + 固定分配 `stat.size + 1`（防读取中增长），读完复核 size/mtime/realpath。
- 回执只给 `filename`（basename）、`size`、`sha256`、`mimeType`、`extension`、`width`、`height`；realpath 不进入任何输出。

## 6. 页面解码表达式（CLI 固定持有）

```js
async function (dataUrl) {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  try { return { width: bitmap.width, height: bitmap.height }; }
  finally { bitmap.close(); }
}
```

- 经 `MtPageClient.callRuntime` 下发，`arguments: [{ value: dataUrl }]`，超时 10 s；dataUrl 由 CLI 构造（`data:<mime>;base64,<bytes>`），不接受模型代码。
- 结果必须 `{width,height}` 正整数，否则 `IMAGE_DECODE_FAILED`。这是"魔数之外的真实解码"：截断的 PNG/JPEG/WebP 会在这里被拒，零上传。
- 防御性上限：`width`、`height` ≤ 16384（Desktop 无此限制；超过的图 Foundry 侧也无法正常使用，且能挡住解压炸弹把页面 OOM）。超出 → `INPUT_INVALID`（`details.reason = "IMAGE_DIMENSIONS_INVALID"`）。
- 代价：字节经 CDP 传两次（解码一次、`upload.base64` 一次），32 MiB 文件约 2 × 44.7 MB JSON；本地 Chrome 实测可接受，常规图片（< 5 MiB）可忽略。不在本期优化。

## 7. 回执、错误与不确定态

- 成功：`data = { status, dataPath（真实 URL）, target: {uuid, kind}|null, image: {…摘要}, steps, warnings(≤50), verification }`；`--out` 存完整回执。upload-only 时 `target: null`。
- 页面 rejected → `error.code` 透传（`IMAGE_TARGET_UNSUPPORTED`、`INPUT_INVALID`、`READ_REF_STALE`…）。
- 上传步骤 `unknown` → 页面回执 `indeterminate`/`partial` → CLI 归一为 `error.code = "JOB_INDETERMINATE"|"PARTIAL_WRITE"`，`retry:false`。
- dispatch 后传输中断（超时/断连/导航）→ `JOB_INDETERMINATE`，`retry:false`；不自动重试（`requestId` 只用于页面自身的幂等恢复，不作为 CLI 重放依据）。
- 新增稳定错误码：`IMAGE_DECODE_FAILED`。其余复用合同既有码。

## 8. 输出纪律

- base64、字节、dataUrl 不进入 stdout/stderr/日志/`details`；错误信息里的本地路径经 `redactLocalPaths`。
- `--out` 回执不含 base64（页面回执本身不含）。
- stdout 仍受 32 KiB 上限约束。

## 9. Fake 夹具与测试矩阵

夹具（`fake-play-page.ts` / `fake-page.ts`，只增不改）：

- 可选 `imageUpload: true`：装 `__MT_AUTH__ = { accessToken: "x" }` 与 `FilePicker.upload` 桩——记录调用（文件名、type、字节数、目标目录），返回 `{ url: "https://files.example/<hash>.<ext>" }`；可脚本化为抛错或挂起。
- 页面 globals 补 `atob`、`Blob`、`File`、`fetch`（仅支持 dataUrl → `{ blob: async () => bytes }`）、`createImageBitmap`（按字节 sha256 查测试预置的 `{width,height}`，查不到则 `throw`，模拟解码失败）。

测试（e2e 经 `runCli` + FakeCdpServer，runtime 为仓内真实副本）：

| 场景 | 期望 |
|---|---|
| upload-only PNG | `completed`，`dataPath` 为桩返回的 URL，`FilePicker.upload` 被调用一次且参数为 `<hash>.png`/`image/png`；stdout 无 base64 |
| 应用到 Actor（`syncPlacedTokens:false/true`） | 复用 actorEdit 链，`img`/prototype Token 指向新 URL；回执 `steps` 含 `upload-image: completed` |
| 应用到 Item / image JournalEntryPage | 目标校验与写入路径走真实 runtime |
| 文本文件 / 截断 PNG | `INPUT_INVALID` / `IMAGE_DECODE_FAILED`，`FilePicker.upload` 零调用 |
| > 32 MiB / 空文件 / 越界 / 非普通文件 | 对应 `FILE_*`/`INPUT_INVALID`，零调用 |
| 通道缺席（无 `__MT_AUTH__` 或无 `FilePicker.upload`） | `CAPABILITY_UNAVAILABLE`，文件不被读取（用不存在的路径也能得到同一错误证明顺序） |
| `dataPath` 输入（相对路径 / 裸 HTTPS / 带 query） | 合法形状直接 dispatch（零上传）；非法 → `INPUT_INVALID` |
| `actor-create`/`actor-edit`/`scene-apply` 带 `sourcePath` | 同一适配器，注入形状正确（桩侧断言） |
| 非渠道：非 GM / 缺 `--yes` / 缺 `--request-id` | `ACTION_FORBIDDEN` / `INPUT_INVALID` |
| `dropAfterNextDispatch` on imageApply | `JOB_INDETERMINATE` + `retry:false` |
| 回执含 `upload-image: unknown`（桩挂起后中断） | `JOB_INDETERMINATE`，不自动重放 |

纯函数单测：魔数判定、`dataPath` 形状校验、入参组装（含 `imageHash` 不出现）、尺寸上限。

## 10. 真实环境验收（本机全栈 + 真实 Chrome）

1. 生成 64×64 PNG：`image-apply` upload-only → 返回真实 URL，`curl -kI` 可取回。
2. 对探针 Actor 应用（`syncPlacedTokens:false`）→ `actor-read` 的 `img` 变为新 URL → 用 `--data-path <原 img URL>` 恢复。
3. 文本文件改名为 `.png` → `INPUT_INVALID`；截断 PNG → `IMAGE_DECODE_FAILED`；退出登录的页面 → `CAPABILITY_UNAVAILABLE`。
4. 记录到 `mtcompat-contracts.md` §13 的表格。

## 11. 实施拆分与估算

| 步骤 | 内容 | 估算 |
|---|---|---|
| 1 | 抽共享 `file-fence.ts`；`image.ts`（魔数/读取/组装/dataPath 校验）；固定解码表达式 | 0.5 人日 |
| 2 | `image-apply` 命令 + 三个复用点的 `sourcePath` 适配；回执投影 | 0.5 人日 |
| 3 | fake 夹具（上传桩、createImageBitmap/fetch/File）与测试矩阵 | 0.5–1 人日 |
| 4 | 真实环境验收 + Skills 文本（prep skill 增加 image-apply 用法与边界） | 0.5 人日 |

合计 2–2.5 人日。全部在 `packages/fvtt-cli` 内，不新增依赖。

## 12. 风险与待定

- **Desktop `imageHash` 白名单问题**：按仓内代码，Desktop 带本地图的 `imageApply`/`sceneApply` 会被当前 runtime 拒绝。属 Desktop 侧问题，建议单独核对；CLI 不受影响。
- **大文件双传**：见 §6；若真实环境 32 MiB 文件延迟不可接受，再评估页面侧一次性暂存。
- **格式范围**：与 Desktop 一致只支持 PNG/JPEG/WebP；GIF/SVG 需另立契约。
- **`sceneImport`**：Foundry JSON / UVTT 导入不在本期；适配器已为其预留 `backgroundSourcePath` 的同构处理。
- **真实通道验收前不宣称完成**：未通过 §10 之前，文档与 Skills 只标注"支持 dataPath"。
