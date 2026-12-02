# 按模型目录表解析上下文窗口

状态：已实现，随 1.0.1 发布。2026-12-02。

## 1. 问题

应用把每个模型登记进 SDK 时，窗口取 `m.contextWindow ?? DEFAULT_CONTEXT_WINDOW`，默认 262144（`apps/desktop/src/main/providers.js`）。用户自建 provider 的模型条目里没有 `contextWindow` 字段，所以所有 BYOK 模型在 SDK 眼里都是 256K。

实际窗口差别很大：DeepSeek V4.1 Flash 是 1M，而 GLM-4V-Plus 只有 16K、Doubao-1.5-Vision-Pro 只有 32K。前者的后果是无谓地提前压缩，并在超过 256K 后把模型输出截成 1 个 token；后者的后果是应用以为还有余量，实际请求已被服务端拒绝。

1.0.1 发布时设置页不暴露这个字段，`upsertProvider` 保存模型时也只保留 `id / name / vision`。之后补了手动覆盖的口子：设置页模型行的 `(context:N)` 后缀（见第 5 节）。

## 2. 目标与非目标

目标：已知模型按目录表自动取到正确窗口，用户升级后立即生效，不需要重新保存 provider；表里没有或表写得不合适时，用户能在设置页按模型手写一个值。

非目标：设置页加单独的数字输入框；维护 `maxTokens` 表；处理平台托管的额外限制。

## 3. 数据：`provider-catalog.json`

在 `vision` 旁边新增 `contextWindow`，结构对齐：

```json
"contextWindow": {
  "exact":    { "<model id 小写>": <token 数> },
  "patterns": [ { "pattern": "<正则>", "value": <token 数> } ],
  "unknown":  [ "<明知查不到、暂用默认值的 model id>" ]
}
```

`exact` 的取值规则：有歧义时一律取较小的数。窗口写大了，超限请求会被服务端直接拒绝，应用不会提前压缩；写小了只是压缩得早一点。阿里云的 K/M 按千进制，其余按二进制。

几个需要知道的取值：

- `k3`：Pro 及以上档位是 1048576，Plus 档只有 262144，表里取保守值。套餐是 Pro 以上的话可以改大。
- `doubao-seed-2-1-pro`：260628 快照是 256K，260915 快照是 1024K，无版本后缀指向哪个未查到，取 256K。
- `gpt-5.5`：官方公告写 400K，另有来源称 API 是 1M，未能在官方文档页核实，取 400K。

`unknown` 里是公开查不到窗口的模型（`Agents-A1`、`Atria-Dawn-Preview`）和只有第三方来源、待确认的旧款（`qwen3.6-flash`、`qwen-vl-max`）。

## 4. 解析：`provider-catalog.js`

`resolveContextWindow(modelId)` 与 `resolveVision` 同一套路：id 转小写，先查 `exact`，再按顺序试 `patterns`，都没有返回 `null`。

`listPresets()` 和 `fetchModels()` 返回的每个模型附带 `contextWindow`（查不到为 `null`），只读信息，供以后设置页展示。

## 5. 应用：`providers.js`

登记时取值（`applyToRuntime`）：

```js
contextWindow: m.contextWindow ?? resolveContextWindow(m.id) ?? DEFAULT_CONTEXT_WINDOW,
```

- 模型条目里显式写了 `contextWindow` 的优先于目录表。手改 `providers.json` 的用户不受影响。
- 解析发生在每次启动和每次重新登记时，所以已经保存过的 provider 升级后直接生效。
- `DEFAULT_CONTEXT_WINDOW` 现在只是兜底值，不要再靠调大它来适配某个模型。

### 手动覆盖：模型行的 `(context:N)` 后缀

设置页「模型」文本框每行一个模型，括号后缀可以写 `(vision)` 和 `(context:1000000)`，顺序不限，例如 `deepseek-flash (vision) (context:900000)`。

- 渲染层 `parseModelLine` 把后缀解析成模型条目的 `contextWindow`，`upsertProvider` 校验并保存（只收正整数），`toPublic` 回给设置页，编辑时还原成后缀。登记时它优先于目录表。
- 只有用户手写了才保存。预设和「获取模型列表」只带出 `(vision)`，不把目录表的窗口钉成显式值，否则以后改表对已保存的 provider 就不生效了。
- 删掉后缀再保存，字段消失，回到按表解析。
- 写成 `(context:…)` 但数字不合法（如 `(context:1m)`、`(context:0)`）时整次保存拒绝并指出行号，不会把后缀当成模型 id 的一部分。想用 `1m` 这类写法就换算成整数再填。

## 6. 与 SDK 的关系

SDK 触发压缩的条件是 `上下文 token > contextWindow − reserveTokens`，`reserveTokens` 默认 16384。窗口改大后压缩点随之后移：1M 的模型约在 98 万 token 处压缩。

`maxTokens` 仍走默认 8192。

## 7. 风险

- 窗口放开后单次请求更贵更慢。`qwen3.7-plus` 超过 256K 的输入按 3 倍价计费。
- 书生端砚这类托管平台可能对第三方模型另设上限，表里是原厂的数字。
- 窗口再大，一条几十万 token 的工具结果也不该出现，那是工具输出预算的事。

## 8. 测试

`apps/desktop/test/provider-catalog.test.mjs`：

- `exact` 命中、大小写不敏感、`patterns` 命中与优先级、未命中返回 `null`。
- 表里每个值都是正的安全整数。
- 覆盖率门禁：遍历 `providers[].models`，每个 id 必须能解析出窗口，或在 `unknown` 里。以后往预设里加模型，必须同时决定窗口，否则 CI 失败。
- `unknown` 里不能出现实际能解析出窗口的 id。

`apps/desktop/test/providers.test.mjs`：

- 有表项的模型登记时窗口取表值；显式 `contextWindow` 优先；无表项取默认。
- 设置页手写的 `(context:N)`：随模型保存、落盘后仍在、`toPublic` 回显；不是正整数时整次保存拒绝且不动已存的模型；删掉后缀后回到表值。

`apps/desktop/test/conversation-renderer.test.mjs`：

- 模型行的后缀解析：`(context:N)` 与 `(vision)` 顺序不限；不认识的后缀留在模型 id 里；写坏的后缀被标记而不是并进 id；预设/拉取不自动带 `(context:N)`，已保存的手写值回填成后缀。
