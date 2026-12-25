---
name: arcane-compendium-discovery
description: 当用户寻找、比较或选择公开的合集包、Compendium 或内容包，且尚未提供仓库或下载链接时使用。“合集包”是一种内容集合，可用于 Foundry VTT / FVTT，也可用于奥法地图等兼容 FVTT 合集包的平台；用户只说“找合集包”或“找内容资源”而未提平台时也应使用。通过 GitHub topics 和仓库元数据进行只读发现，再按目标平台、规则系统、版本和语言筛选；不查询运行中游戏或战役内的条目/UUID，不直接下载、安装或导入。
---

# 公开合集包发现

当用户要求寻找合集包时，不以用户是否提到 Foundry VTT、FVTT 或奥法地图作为触发前提。
先识别目标平台、规则系统、版本、语言和内容范围，再选择合适的公开检索路径。

## 范围与交互预算

用户交互预算：0。发现阶段只做只读检索和元数据核查，不让用户选择技术工具、
提供 GitHub 账号或确认网络读取。

本 skill 负责：

- 发现公开仓库、公开发布页和社区索引中的合集包候选；
- 按目标平台、规则系统、版本、语言和内容范围比较候选；
- 提供项目原名、公开 URL、匹配依据和尚未核实的信息。

本 skill 不负责：

- 查询运行中游戏或战役内的条目、文档或 UUID；
- 下载合集 ZIP、安装本机模块、启用模块或导入个人资料库；
- 把规则原文转换成可导入内容，或凭记忆补全候选信息。

缺少平台、规则或版本信息时不追问。先进行宽一些的检索，再按实际候选分组；
不得擅自把未指定版本解释为某一版规则。

## 第一步：确定检索条件

从用户请求中提取：

- 目标平台：奥法地图、Foundry VTT、其他兼容平台，或未指定；
- 规则系统：D&D、CoC、其他系统，或未指定；
- 规则版本：2014、2024、7e、其他版本，或未指定；
- 语言：中文、英文、其他语言，或未指定；
- 内容范围：职业、种族、法术、物品、怪物、调查员资源或完整合集等。

用户明确指定的规则、版本和语言是结果筛选条件，不能在无结果时静默换成其他版本
或语言。topic 可能不完整，因此可以更换查询词和检索入口，但最终候选必须重新核实。

用户未指定语言时，可以将对话语言用于补充查询，但不把它作为硬性排除条件。

用户只说“找奥法地图合集”时，GitHub 检索仍可使用 FVTT、Foundry VTT、
Compendium 等发布侧常用术语，再核实候选是否满足奥法地图的导入要求。

## 第二步：优先使用 GitHub Repository Search API

通过当前环境可用的只读 HTTP 能力访问 GitHub 公共 Repository Search API。
不要求用户安装 `gh`，不为公开搜索索取账号、token 或 cookie。

API 模板：

```text
https://api.github.com/search/repositories?q=<URL编码后的查询>&per_page=10
```

优先读取返回项中的：

```text
full_name
html_url
description
topics
updated_at
```

`html_url` 是候选仓库的正式公开地址；不要把 API 地址、代理地址或搜索结果页地址
当作项目主页。

### 规则与 topic 查询表

以下查询按需追加 `topic:chinese`；用户没有指定语言时，不强制添加语言过滤。

| 用户意图 | 首轮查询 | 补充查询 |
| --- | --- | --- |
| D&D 2014 | `topic:dnd2014 topic:fvtt` | `topic:dnd5e2014 topic:fvtt` |
| D&D 2024 / 5R | `topic:dnd2024 topic:fvtt` | `topic:dnd5e2024 topic:fvtt` |
| D&D 未指定版本 | `topic:dnd5e topic:fvtt` | `topic:dnd5e topic:foundry-vtt` |
| CoC 7e | `topic:coc7e topic:fvtt` | `topic:call-of-cthulhu topic:fvtt` |
| CoC 未指定版本 | `topic:coc topic:fvtt` | `topic:call-of-cthulhu topic:fvtt` |
| 其他规则 | `<规则关键词> topic:fvtt` | 加规则别名、运行系统或内容类型 |
| 规则未指定 | `topic:fvtt` | 按用户语言和内容关键词收窄 |

CoC 的 `brp` 是运行系统线索，不作为首轮唯一规则词。D&D 未指定版本时，
候选应按 2014、2024 或无法确认版本分组。

### 查询不足时如何调整

1. 先换同一语义的 topic 或别名，不直接放弃用户指定条件。
2. 再用 GitHub API 的普通关键词查询，例如 `dnd2014 fvtt`、`coc7e fvtt`。
3. 结果过多时增加内容、语言或运行系统关键词；结果过少时减少非必要关键词。
4. `total_count: 0` 只表示当前查询没有匹配，不表示公开网络上不存在合集包。

## 第三步：直接读取 GitHub 页面

API 不可用、受到限流或返回信息不足时，直接读取对应的公开页面：

```text
https://github.com/topics/<topic>
https://github.com/search?q=<URL编码后的查询>&type=repositories
```

topic 页面一次只表达一个 topic，需要结合仓库描述、README 和其他元数据继续筛选，
不能把它当作多 topic API 查询的完全等价替代。

## 第四步：使用 web_search 补充发现

GitHub API 和直接页面不可用、结果过少或候选信息不足时，仅在 `web_search` 已在当前工具列表激活时使用 `web_search` 搜索（未激活则跳过本步，不要假设其它搜索工具）：

- 规则名称、版本、语言和目标平台；
- “合集包”“内容包”“Compendium”“模组包”等同义词；
- 公开仓库、项目发布页、社区资源索引和作者发布说明。

示例查询：

```text
D&D 2024 中文 合集包
CoC 7e FVTT 合集包
Foundry VTT Chinese compendium 2014
```

`web_search` 用于扩大召回和寻找线索，不承担精确的 topic 过滤。搜索结果应回到
仓库 README、Releases 或项目原始发布页核实；搜索摘要不能代替完整元数据。

## GitHub 连接失败不是“没有合集包”

连接超时、reset、TLS 中断、限流或页面不可用时，继续尝试上述其他公开入口，
并区分：

- 当前查询无匹配；
- 当前入口访问失败；
- 找到候选但无法核实；
- 多个入口均不可用。

无法完成检索时，如实说明已经尝试的入口和失败原因，不报告“没有合集包”。
找到名称但无法读取原始页面时，可以列为未核实线索，不能描述成已验证候选。

现有 `--github-mirror-prefix` 属于 `arcane-fvtt-mods` 的 manifest/ZIP 安装流程，
不覆盖 GitHub API 搜索。本 skill 不宣称具备该 API 加速能力，也不向任何代理发送
GitHub token、cookie 或其他凭据。

## 候选核实

给出候选前，尽量读取仓库描述、topics、README、Releases 和小型 JSON 元数据，
核实：

- 合集实际包含的内容与数量范围；
- 规则系统和版本；
- 语言；
- 适用的 Foundry 系统与兼容版本；
- 是否提供公开发布工件；
- 面向奥法地图时，是否有可核实的导入说明；
- 来源、许可或权利说明中影响使用的限制。

只读取网页正文和小型元数据，不下载 ZIP。无法核实的项目明确写“未核实”，
不从名称或 topic 猜测实际内容、兼容性、安全性或授权状态。

## 来源汇报

- 如实说明候选来自 GitHub Repository Search API、GitHub topic / Repository Search
  页面，还是 `web_search`。
- 给出候选项目原名和实际公开 URL，并附上用于判断的仓库描述、README、Releases
  或原始发布页证据。
- 只读过搜索摘要、尚未读到原始页面的条目，标为未核实线索。

## 输出

按用户明确提出的目标平台、规则系统、版本、语言和内容匹配程度排列候选。

默认给出最多三个较匹配候选；用户未指定规则版本时，可按版本分组，每组最多两个。
每个候选包括：

- 项目原名及公开仓库或发布页链接；
- 匹配的规则、版本、语言和内容范围；
- 发布与兼容性证据；
- 发现来源；
- 尚未核实的信息。

用户只要求寻找时，到候选和证据为止，不自动下载或进入安装流程。
没有已验证候选时，报告查询范围和缺失信息，不凭记忆编造项目或 URL。

## 后续交接

- 用户继续要求安装到本机 Foundry：加载 `arcane-fvtt-mods`，遵守其下载、校验、
  风险提示、备份和启用流程。
- 用户提供本地 module ZIP 并要求上传或替换奥法地图个人内容包：加载
  `arcane-mt-packs`，遵守其大厅读取、文件边界和写入审批流程。
- 用户改为查询运行中 Foundry 的职业、法术、物品或来源 UUID：加载
  `arcane-actor`。
- 用户在最初请求中就要求“找到并安装/导入”：发现阶段仍保持只读，确定候选后
  按实际物料和目标平台加载对应执行 skill，不以发现授权替代安装或导入授权。

---

<!-- target adapter: desktop -->

## 桌面端（ArcaneDesk）工具对齐

- 发现阶段只读，不下载 ZIP；本机安装交 `arcane-fvtt-mods`，本地 module ZIP 上传/替换奥法地图个人内容包交 `arcane-mt-packs`，运行中世界的职业/法术/物品/UUID 查询交 `arcane-actor`。
- 输出记录实际发现入口、项目公开 URL 与核实证据；只读到摘要的线索不得写成已验证候选。
