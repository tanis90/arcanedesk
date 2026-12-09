# Skill 设计契约

状态：生效中。约束对象：本仓库所有面向用户的 agent skill（`apps/desktop/skills/prep/` 下）。
修改任何 skill 前先读本文；与本文冲突的改动，先改本文再改 skill。

分工：`SKILL.md` 是运行时操作手册，写进 agent 上下文，每个字都占 token；本文是设计期契约，
不进 App 包也不进发布 bundle。SKILL.md 里每一个用户交互、默认值和安全声明，都应能在本文
找到归属类别（第 3 节）或决策记录（第 6 节）。

## 1. 用户身份

目标用户是不懂技术的小白 DM。

- 不知道 Node、SHA256、manifest、数据目录是什么，也没有能力判断它们。
- 不应被要求做任何技术判断。问小白技术问题等于转嫁责任，还会训练他无脑点"是"。
- 他能完成的是点击类操作：按图文指引复制链接、拖入文件、点弹窗、在网页里按步骤操作。

## 2. 交互预算

每个 skill 先声明自己的用户交互预算：一次完整任务允许几个交互点，每个交互点必须满足
"只有他能做"（法律/账户/系统边界）或"一句话能答"（合并后的信任决策）。除此之外不得再有
提问、确认或选择；新增任何交互前，先论证为什么不能归入预算内已有交互点。

参考实现是 `arcane-fvtt-setup` 的 4 点：给物料 → 确认计划 → OS 弹窗 → 浏览器收尾。

## 3. 决策三分法

每个候选交互先归类：

- **A 类 法律/账户/系统边界**：必须人来。agent 的职责是保姆化指引，把认知负担降到接近零。
- **B 类 信任决策**：合并进执行计划，随确认门一次确认，不单问。
- **C 类 技术细节**：不问。用默认值 + 可逆操作 + 事后报告替代询问。

## 4. 读写分层与确认门

需要用户确认计划的 skill，按角色而不是大小划分读写：

- **读**：本地物料的哈希/签名/结构检查、HEAD 请求拿体积、小 JSON 元数据（索引、manifest、
  profile）。注意"读远端索引"常伴随落盘缓存，只要不产生对用户可见状态的变更就算读。
- **写**：任何载荷压缩包下载（哪怕几 KB）、解压、目标目录创建/变更、服务停启。

确认门之前只准读。计划展示装什么、版本、总量、准确路径（不存在的标"将新建"），用户一句
"可以/继续"放行。确认针对这份计划的版本、体积、哈希与路径：执行端用机器可校验的方式锁死
计划（如 `--expected-*` 参数），远端漂移由工具拒绝，不再问用户；计划变了（重新解析出不同
结果）必须重新展示并再次确认。用户临时说"跳过某部分"等于改计划，按新计划重新确认。

## 5. 安全底线

交互精简不触碰以下纪律：

- 不代取付费工件、license，不代替用户同意 EULA。
- 不绕过 UAC / Gatekeeper / 安全软件；静默安装不得用于绕过提权。
- 不静默覆盖用户已有的安装、内容与数据；自动备份策略必须"备份成功才继续、备份位置写进报告"。
- 所有下载先落盘、验证，再按已确认的计划使用；不执行网络响应。
- 不打印 license key、完整配置文件或凭据。

## 6. 决策记录

已拍板的具体决策按 skill 归档，一行一条：决策 + 一句理由。改决策先改这里。

### arcane-compendium-discovery（2026-12-01）

- 用户交互预算 0：公开合集发现、规则/版本/语言筛选及来源核查都是 C 类技术细节；缺少条件时分组报告，不替用户默认规则版本。
- 发现主路径是 GitHub Repository Search API → GitHub 公开页面 → `web_search` 补充；`web_search` 不冒充等价 topic 过滤，连接失败不等于无结果。
- 发现只读，不下载 ZIP；本机安装交 `arcane-fvtt-mods`，本地 module ZIP 上传/替换奥法地图个人内容包交 `arcane-mt-packs`，各自的文件边界和写入审批不变。
- 输出记录实际发现入口、项目公开 URL 与核实证据；只读到摘要的线索不得写成已验证候选。

### arcane-fvtt-mods 镜像发现流（2026-10-22）

- 点名 mod 的默认路径从「让用户给 manifest URL」改为 web_search → `foundry_module_prepare`
  → `mirror-install`：用户往往只知道 mod 名字，URL 是 agent 该自己查的东西（C 类技术细节）。
- 轮询/下载/安装不进原生工具：工具只做一次毫秒级 `POST /v1/mods/jobs` 透传，其余交给
  agent 的既有能力（curl/CLI）。服务端 fire-and-forget，超时放弃零损失，下次 prepare 直接
  ready——主进程因此不需要后台链、job Map 或 deadline 交接。
- `mirror-install` 用退出码表达状态：2 = 仍在排队（不是失败，稍后重试即秒取），1 = 真失败
  （含 sha256/体积不符的篡改判定，下载文件已删除）。agent 据退出码决定是否换路，不用解析文本。
- `poll_url` / `download_url` 是 job 级短时效凭证：可入对话与命令，但不得外传或落进仓库；
  key 只在主进程拼 Authorization，永远不进工具结果。
- 镜像来源强制 sha256（job 响应下发），不符即拒装删文件；不再叠加用户确认——机器校验失败
  是执行端的硬门，不是让小白判断的技术问题。

### arcane-fvtt-mods 仓库 URL 直查（2026-10-26）

- 用户给的是仓库链接时，整条 URL 原样进 `foundry_module_prepare` 的 `query`：owner/repo
  归一化索引是服务端最精确的身份反查，agent 自己截路径猜 `module_id` 必错（repo 名、
  release 包名、`module.json` 里的 id 三者经常不同）；仍是 C 类技术细节，零新增交互。
- 安装身份只认响应里的 `module_id`，不认 URL 里的 repo 名；仓库首页不是 manifest，
  直查 `blocked`/`not_configured` 才回落 manifest 直连并照常给一次风险提示。
- `suggestions`（相近模块推荐）按条件式处理：响应里出现才用其中的确切 `module_id` 重试，
  不承诺上线时点，也不作为新的状态分支。

### arcane-fvtt-mods 世界展示索引与纯发现放宽（2026-10-13）

- `world-catalog` 合并站点世界展示索引（tagline/description/compat/players/duration/stats/tags/
  credits/moduleLinks，字段只增不改）：rows 的工件事实（version/bytes/sha256/URL）永远只取根
  索引，展示数据获取/解析/校验失败整体降级为 `displayIndexStatus: "unavailable"`，不部分应用、
  不阻塞对账；web 视觉素材（previewBase/cover/maps/characters）不进 CLI 输出，看图引导去官网
  世界页。
- `--allow-missing-data-dir` 放宽到纯发现：只读 `world-catalog` 在用户尚未安装 FVTT、Data 目录
  可能不存在时也可传该旗标（先看有什么世界再决定装不装）；修订 2026-08-31 记录中"仅 setup
  全新安装流程使用"的范围限定，stage/commit 永远严格不变，写路径的硬报错警报器保留。

### A 组缺口 G1/G2 与 NPC 入口（2026-09-15）

- G1 种族 Trait 选择进 plan/advance：race 流程的技能/工具/语言 Trait 池下发为
  `choiceRequirements`（fill 键约定后被 2026-09-16 槽位寻址取代为 `key` + `choices.bySlot`），通配符池
  （`languages:*`）用系统自带 `Trait.mixedChoices` 展开为具体 key 再下发——候选与
  匹配共用一套词汇表，模型拿到的是可执行枚举不是通配符；注册表不可用时回退原始池
  + 前缀匹配。实证：人类额外语言池原生就是 `languages:*`，不展开模型无从填写。
- G2 法术位填充 slotFill：0 级建档的 advance 收尾把 `system.spells.spellN/pact.value`
  填到 `max`（回执 `slotFill:{before,after}`），与 hpFill 同门（preLevel===0）；
  既有角色不动余量。HP 收尾仍只对 character；NPC 不 hpFill（保留战斗史语义）。
- NPC 入口放开：plan/advance 的 actor 类型门从 character-only 改为 character|npc；
  NPC 加职业等级的 HP 用怪物体型骰（`actor.system.attributes.hd.denomination`）固定
  均值、无首级满骰。实证：兽人（2d8,con+3）+法师 5 级 → hp 55、hd 7d8、slotFill
  4/3/2，与原生公式逐点一致。
- 发现顺序定稿：browse class → browse race → plan（必带 `raceUuid`）——种族侧选择
  依赖 raceUuid 进 plan，原"class → plan → race"顺序会让语言选择漏出填写清单。

### A 系列 trace 解剖优化（D1-D6，2026-09-15）

- D1 HP 永不询问：HP 槽撤出 plan 的 choiceRequirements（1 级满骰、后续级固定均值，
  dnd5e 原生计算，automaticSteps 给信息摘要）；choices.hp 保留为 advance 隐藏覆盖
  （DM 掷骰 HP 才传），plan 不下发。实证：A1 模型因 hp-mode 槽语义不明翻系统源码
  8 次，而默认行为本就正确。
- D2 不做 HP 数值 preview/公式教学：对错由 benchmark 验收夹具判断，skill 引导模型
  信任工具，不教模型自行验算派生值。
- D3 receipt 即终态：advance verification 扩展为 abilities（before/after + race/asi
  分解）/subclass/race/movement/languages/traits/proficiency/spellcasting/ac/resources
  全字段——验收器查什么回执报什么，替代 34KB 裸 dump 式回读。亚种 = 独立 race 条目
  沿用。选择型种族（半精灵自选属性、变体人类专长、高等精灵戏法）v1 走执行路径
  （advance 后 actor_update SET 补终值 + 报告注明）；种族侧选择池进 plan/choices 是
  backlog 最高优先级——工具不支持就迭代工具，不让模型长期手搓。
- D4 browse names[] 批量解析：记忆名单一次 ≤50 个，每个名字独立做单一语言子串/
  identifier 匹配（"火球 Fireball" 式中英组合串已实证 0 命中）；unique 直接取 uuid、
  ambiguous 多为跨规则重名（传 rules 收窄）、miss 才翻页/search 兜底。匹配算法不变。
- D5 skill 只教理想路径、不写禁令：模型绕开工具走裸 JS 是"工具不如裸 JS 好用"的
  强信号，harness jsFallback 遥测天然记录，靠迭代工具收敛而非禁令压制。本条软化
  2026-09-15"发现工具三分"记录里"禁止裸 eval 回读自检"的表述为正面路径教学。
- D6 未点名装备从简（benchmark 与生产 skill 一致）：DM 点名的装备精确解析；未点名
  起始装备按常识名单一次 names[] 带过，不逐件考证价格/包来源/备选组合。

### 专精落地检测与回执活动计数（2026-09-15）

- 专精槽独立 fill 键 `choices.expertise`（后被 2026-09-16 槽位寻址取代为专精槽自己的
  bySlot key，机制不变）：与 choices.skills 共用词汇表（skills:/tool:
  key）但不共消费队列——take() 每值只消费一次，同 key 双填在唯一性约束下本就不可表达
  （v5 B2 模型发 4 熟练 + 2 新 key，dnd5e 原生对未熟练目标静默丢弃 1→2 从不 0→2，
  模型被迫裸写 `skills.slt.value:2` 补锅，读取 before=0 实锤）。
- 双层防护：写入前校验——专精每个值必须在"卡面已熟练 ∪ 本次调用前面技能/工具槽已选"
  集合内，非法值以 ADVANCEMENT_NEEDS_CHOICE 整体拒绝并点名（零写入）；写入后兜底——
  按定居值复查，仍被丢弃的回执 `warnings` 报 `EXPERTISE_NOT_LANDED`。plan 侧
  choiceRequirement 带 `mode:"expertise"` + `note` 说明该规则。
- 回执 `verification.traits.expertise:{skills,tools}`（value≥2 清单）让专精对账免于
  回读；grantedItems/createdItems/spellFill.created 条目带 `activities` 计数，
  "武器攻击活动在不在卡面"从回执直接可查（v5 A3/B1 各有一次活动回读）。
- 教义保持正面路径：skill 只教"专精槽填 choices.expertise + 先熟练后专精"，不列禁令
  （沿用 D5）。
- NPC 回执 `preservation.changed`：advance 前后对怪物固有特性族（dr/di/dv/ci/cv/senses/
  size/languages/details.type/movement）做 before/after diff，空数组 = 原卡未动。实证：
  v6 B1/B2 模型为证明原怪物保留，dump 全量 traits + 遍历 NPC schema 字段各 3-5 次；
  把"保留证明"做成回执字段后这些回读全部不必要。grantedItems 同步补 `identifier`。

### arcane-dnd5e-rules（2026-09-09）

- 用户交互预算0：读取随包提供的SRD资料、选择查询路径属于C类技术细节，不要求DM确认。
- SKILL.md兼任规则索引和查询说明；通过已有read/shell查本地Markdown，不新增查询脚本或工具，不预装完整正文到系统提示。
- 来源固定为5thSRD的SRD 5.1文本快照，附来源/署名；规则正文与本地分发调整分开记录。查不到的扩展规则不当成SRD事实。
- 区分职业、NPC数据块及FVTT实现；依据规则核对实际状态，不要求模型盲信工具，也不把玩家角色完整升级流程强加给NPC。

### arcane-fvtt-setup / arcane-fvtt-mods（2026-08-31）

- Demo 环境默认安装：用户说"帮我装 Foundry"即含 Demo world 及 profile 解析出的
  system/modules，不二次询问；一个 world 体积很小，多问一次的打扰大于收益。OSS 尚未发布
  world 时不猜 URL，Core 安装独立成功即可交接。
- 清单外第三方 mod：先查 arcane mirror 索引；未收录的给一次大白话风险提示（含官网
  arcanedesk.bitterbebop.cn 收录反馈渠道），用户确认后照装。小白没有能力也没有兴趣判断
  第三方包安全性，反复问只会训练无脑点"是"。哈希由 agent 计算核对、写进报告，不把 hex 串
  交给用户判断。
- mirror 有的内容全部走 mirror（含 dnd5e）：`community-distribution.json` 的 GitHub 条目
  降级为出处/许可证记录，不是安装来源或校验基准。禁止混链校验——mirror ZIP 为重打包，
  哈希本就不同，混链必产生误报。
- setup 交互预算定为 4 点：给付费物料 / 确认安装计划 / OS 弹窗 / 浏览器收尾。
  旧版"交付物料即授权整个计划"让下载在确认前开始，不符合"先看一眼再动"的预期。
- 目录推导规则：用户只给一个位置视为父目录，Core = `<父目录>\FoundryVTT-<版本>`、
  Data = `<父目录>\foundry-data`；明确分开指定的原样采用并各自校验；只说 Data 位置的
  Data 用它、Core 用默认。均不反问——路径推导是 C 类，默认值 + 报告足够。
- 只读旗标 `--allow-missing-data-dir` 不做全局容忍：仅 setup 全新安装流程的只读命令使用，
  输出带 `dataDirExists` 标记；stage/commit 永远严格。既有实例场景目录不存在时的硬报错是
  刻意的错误路径警报器。
- 路径表述纪律：所有路径用完整形态（`<数据目录>/Data/systems/<id>`），禁止 `Data/systems`
  裸简写——外层数据目录与内层 `Data/` 同名，简写已在真实会话中导致 system 装错层级。
  装完必须从最终绝对路径回读 manifest（id/version），当场验收。
- 逐次下载确认、无预声明哈希时再确认、单项超 250 MB 确认：全部取消，并入计划确认门。
- 覆盖冲突：自动时间戳备份即授权，备份成功才继续，备份位置写进报告。

### arcane-fvtt-mods 新装 mod 自动启用（2026-09-30）

- 新装 mod 默认自动启用：用户让装 mod 即含“装完能用”的预期，装完让用户自己去
  Manage Modules 勾选是纯打扰。该纪律自 6db6973 起存在但当时未留档，本次补记并修订。
- 启用状态的实体是 world core setting `moduleConfiguration`（v13 存于 LevelDB，实证于
  本机 arcane-demo world 的 `data/settings/`）。唯一安全的写路径是 ready GM 会话里
  `game.settings.set`——与官方 Manage Modules UI 完全同源；直写数据库或 LevelDB
  settings 文件的禁令原样保留。
- 写入必须合并：先读现有配置，并入新 mod 与安装计划已解析的 required dependencies，不动
  已有条目；`game.reload()` 后回读 `version`/`active` 验收。
- 启用是写操作，并入安装计划的确认门一并告知，不做计划外静默副作用。够不到 ready GM
  会话（世界未运行、无 GM 权限、目标世界不明确）时回退为提醒用户手动启用。

### arcane-module-to-fvtt / arcane-module-style-marking（2026-09-26）

- 两个新 skill 收编自真实模组建设项目的 `.pi/skills/`。交互预算：module-to-fvtt 恒定 2 次
  （阶段 0 决策清单一页合并确认，每项带推荐默认值；完工后偏差清单随报告一次评审），
  style-marking 恒定 0 次（人工确认清单是交付物不是交互点，信号够不着的段落不猜不问）。
- style-marking 的写入脚本移植为 Node（mark-apply.mjs，仅 node builtins）：bundle 全平台
  分发，ps1 只能跑 Windows；三阶段纪律（先全部断言 → 时间戳备份 → 剥除比对核验）原样保留。
- 模组 PDF 版面 JSON 走 `mineru-open-api extract -f json`（精准模式，需 Token）；免 Token 的
  flash-extract 只有 md 没有 bbox，信号 B（版面几何）不可用——前提写进 SKILL.md。
- 服务器启停、锁文件、端口清理归 arcane-fvtt-ops，module-to-fvtt 不碰进程；脚本一律
  用 ARCANE_FVTT_NODE 运行，与 ops 的环境约定同源。
- 条目来源优先级沿用 arcane-actor-update（2026-09-01）既有决策，覆盖建世界全流程：Item 条目
  默认从 arcane-dnd5e-2014-automation 模块合集包拿，缺条目才回退 dnd5e.* 并在报告写明来源，
  禁止凭记忆手写条目数据。module-to-fvtt 原稿只写"合集已有就引用、不重复自建"，漏了来源
  优先级——工具流（browse/plan 去重模块包优先）天然遵守，手工 content_search/eval 路径现由
  SKILL.md 阶段 3 与 dnd5e-pitfalls §5 补齐；怪物 Actor 模块包不收，引系统包。

### arcane-module-reader（2026-08-31）

- 交互预算恒定 1 次：CLI 就绪后先跑 `auth --show`（纯本地查询）探测，按结果二选一——
  已配置 Token 只问上传确认；未配置则把上传披露和"精准/免 Token"选择合并成一句。
  注册引导算那一次提问的延续，不算新交互点。已导入模组重新导入 0 次提问。
- MinerU CLI 安装是 C 类自治：只用两个官方 URL、先落盘并亲自读脚本、执行后无条件计算
  SHA256 作为本次安装指纹写进报告（CDN 不提供发布方校验值，不宣称匹配官方哈希）。
  不让用户审批脚本内容或哈希串——那是把技术责任转嫁回小白。
- 删除">100 页整本/分段"二选一：按所选模式直接跑（精准整本；免 Token 以 20 页分段），
  事后报告分段数与占位符页码范围。精准模式降级为出现实际质量问题时的事后建议话术，
  不打断流程等回答。
- Token 持久化是流程的一部分，不是可选项：用户发来 Token 后，agent 用 stdin 管道写入
  `mineru-open-api auth`（既有 `config.yaml` 先时间戳备份，`auth` 覆盖不留副本），
  再用 `auth --show` 回读验证掩码首尾，并明确告诉用户"下次新对话不用再注册"。
  `MINERU_TOKEN` 环境变量只是临时手段，不允许作为默认交付形态。
- `extract` 运行中遇 HTTP 401 / `msgCode A0211`（Token 失效）：不打断流程，降级免
  Token 分段跑完，报告说明并建议按持久化流程更新 Token。
- 上传同意以"上下文里有没有回答记录"为准：agent 上下文里已有用户回答那次提问的记录
  就不再问，后续文档直接沿用；没有记录才在第一次上传前问。不按"每份文档"重复问——
  用户见过一次即知情，不同意就不会再把 PDF 交给模型，反复问是打扰。表述上不给模型
  发明"会话边界"概念，只让它检查自己上下文里有没有记录。用户只说"导入"不视为同意
  第三方云上传。

### 发现工具三分：browse / plan / search（2026-09-15）

- `foundry_content_list` 拆为 `foundry_advancement_plan`（升级计划唯一来源）与
  `foundry_compendium_browse`（条件枚举 + uuids 读全文，吸收旧 detail）；`foundry_content_search`
  收窄为身份解析兜底。硬切换无别名——与 main 的差异是探索性质，定稿即可破坏性变更。
- 车卡发现三次拿全：browse type:"class" → plan → browse type:"race"；目录按
  rules+identifier 去重、arcane 模块包优先、2014/2024 双版本各自成行；rules 参数不传，
  由 classUuid 锚定推导。理由：实证模型在 search 中文名与 50/页翻页上浪费轮次，目录化
  把"找身份"从模糊搜索变为一次枚举。
- 写路径回执即对账：advance/grant_items 的 verification 回执就是验收依据，禁止裸 eval
  回读自检同一结果——旧"回读 actor.items 数数"教义只适用于裸 JS 授予回退路径。
- 建档写工具（actor_create/update/grant_items）补进 skill 教学：工具早已激活但零教学，
  实证 A1/A2 模型零调用；装备与法师法术书统一走 advance 的 additionalItems 单次写入。
- 完整 spec 见 `foundry-prep-tools-spec.md`（含 A1-A3 预期路径与验收标准）。

### 准备施法者全法术列表（2026-09-15）

- 用户裁决：准备施法者（2014 牧/德/圣/奇械）建卡时直接授满理论上能会的全部法术——他们
  规则上"会"整个职业法术列表，"准备 N 个"是长休时的页签标记，留给 DM 与玩家在游戏中
  自行协商；工具不管理准备（与 2026-09-14 的 prepared 决议一致：那不是数量管理）。
  法师不受此影响：法术书是独立的已知子集概念（book 照旧）。
- `spellBudget.fullList: {maxLevel, count, candidates}`：枚举来自模块合集包法术文档上的
  `flags.<moduleId>.spellClasses`（模块 build 时从 donor 法术表注入，522/522 全覆盖，
  含非 SRD 条目），运行时按职业 identifier + 最高法术位环（progression 环位表硬编码）
  过滤，不再硬编码法术清单；2024 包无此标注，2024 职业维持不下发（已知限制）。
- `actorAdvance` 新增 `fullSpellList: true` 开关：落地后按列表自动授予（≤50 一批、按来源
  UUID 去重——领域法术不会叠双），模型无需回抄 30+ 个 uuid；非 fullList 职业传此开关在
  任何写入前以 INPUT_INVALID 拒绝。list 侧仍下发完整 candidates：模型看得见将授什么。
- benchmark 语义同步：该教义进公共 skill（两臂共享）；A3 期望从"6 个点名准备法术 + 4 个
  领域法术 = 10"改为"2014 牧师 ≤2 环全列表 = 34"（SRD 32 + 典礼术/借鉴才学，验收器按
  计数制，非 SRD 条目不参与 known-membership 校验）。

### arcane-fvtt-server（2026-09-20）

（2026-10-01 更新：本 skill 已并入 `arcane-fvtt-setup`，见下方合并记录；以下条目继续
约束服务器轨道的行为，预算与话术原样有效。）

- 交互预算 5 点：接入三事实问 / 用户终端跑公钥安装命令 / 冲突三选一 / "停着要不要启动" /
  激活面板用户自填 adminKey+license。安全组放行、下载源选择、发行版探测等全部是 skill
  侧探测或并行提示，不占交互点。
- 决策三分法：探测序列 P1-P7 只读采集（C 类技术细节，零问话）；冲突三选一与残余问点是
  B 类用户偏好；license/adminKey/SSH 私钥是 A 类用户资产，agent 永不代填/永不接触
  （私钥永不进对话，会话会被持久化快照重放）。
- 部署形态：镜像 tar.gz 走 arcane mirror（零 docker pull/registry）；公网开放 30000 是
  部署目的，安全边界是 FVTT 账号体系；CDP 调试端口绝不可公网暴露。

### arcane-fvtt-setup 吸收 arcane-fvtt-server（2026-10-01）

- 合并为单一安装 skill，保留 `arcane-fvtt-setup` 名字：触发面、system prompt 断言与
  skill.loaded 遥测归因连续；`arcane-fvtt-server` 目录删除，其 references 以
  `server-*` 前缀迁入 setup 的 references/。
- 目标判定进 skill 内部：local | server 由用户语境判定（明说服务器/云/ECS/SSH →
  server，其余默认 local），路由是 skill 内的判定不再是 skill 边界；确认门前两条
  轨道全部只读，判定可无损切换。
- 交互预算改轨道制：local 4 点 / server 5 点，分别沿用 2026-08-31 与 2026-09-20
  记录，合并不新增、不合并交互点。
- 共享主干只写一次：本体三要素话术（入口同为 Purchased Licenses → Older Stable
  13.351，Operating System 下拉按轨道分叉）；钉版基线声明（本机以
  community-distribution.json、服务器以 server-release.json 为准，发布管线保证一致）；
  Demo 环境收口 arcane-fvtt-mods；验收统一 `/api/status` 口径；安全底线取两边并集
  （并入 server 的"私钥永不进对话"与"零 docker pull"）。
- 轨道细节只进 references（硬规矩）：server 的 Docker/镜像通道/冲突处理/裸机纪律、
  local 的平台物料细节都不进 SKILL.md，防主干 token 膨胀；fvtt-skills 测试按
  SKILL.md 与 local-install.md 分层锁定。
- 服务器接管运维归本 skill server 轨道：服务器在跑且基线一致时由 setup 直接接管
  （沿用 server-ssh.md 的 SSH 通道与探测口径）；`arcane-fvtt-ops` 只管本机既有
  实例，其"远程模式"仍是 server-deploy-plan 里未实现的规划，路由与文案不得再
  引用它，待该规划真正实现时再改口。

### arcane-actor-update（2026-09-14）

- 法术授予不置 `system.prepared`：dnd5e 5.3.3 源码确认 prepared 只是法术书页签标记，
  无任何 usage/施放闸门；置准备是额外写操作且会把"合集默认值"覆写漂移。保持默认即可，
  用户明确要求才设置。character benchmark 校验同步移除 prepared 断言（降级为诊断项）。

### 建档属性与候选池水合（2026-09-15）

- 基础属性建档主路径是 `actor_create` 的 `dnd5e.abilities`（六属性整数 1..20）：实测种族
  与 ASI 加成不是 ActiveEffect，而是 advance 执行时对基础值做加法（两张自测卡
  abilityEffects 全空、数值逐项对得上），SET 型写入必须先于 advance——create 结构性保证
  顺序，不靠教义约束。`actor_update` 的 abilities 是 SET 语义修正路径：advance 之后写入
  必须含种族/ASI 的最终基础值。readRef 覆盖六个 `system.abilities.*.value`（actor_get
  默认下发），写前必读纪律不变。
- plan 的 `choiceRequirements` 统一水合 `candidateNames`：pool-uuid 从合集 index 取名、
  trait-key 走 dnd5e `Trait.keyLabel` 本地化（子职业池已有名）。模型在 plan 出口即可做
  语义选择，废掉"候选只有 uuid 再发 uuids-browse 水合"的强制往返（自测每案 +1 次）。
- 0 级建档的 advance 收尾自动把 `hp.value` 拉到派生好的 `hp.max`（只拉不压、回执
  `hpFill:{before,after}` 可见）：value 是 HP 步用各步当时体质调整值累加的定格历史，
  max 是 prepare 用最终体质重算的派生值，车卡中途种族 ASI 必然让两条通道对不上
  （dnd5e 源码实证；prepare 只有 min(value,max) 钳制，少了不补）。界定签名用
  "advance 前 details.level === 0"——0 级角色没有战斗史，拉满不抹任何真实状态；
  既有角色（≥1 级）升级不动当前 HP（规则语义是 max 增量同步加 value，系统已正确实现）。
  无新入参：车卡场景终态恒为满血，中间累加是纯噪声，不需要模型传旗标。

### foundry_content_list spellBudget（2026-09-14）

- `contentList(type=classFeature)` 新增 advisory 字段 `spellBudget: {ability, progression,
  cantrips?, known?, book?}`，数值全部来自 SDK runtime 硬编码的 SRD 规则表（2014/2024 两版
  + TCE 奇械），按 `source.rules` 或 classUuid 含 `classes24` 判版本、按 identifier 查表。
  非施法职业返回 null；0 值字段省略（如 1 级游侠 known=0 不下发）。
- 用户裁决：prepared 数量与公式一律不下发——准备只是页签标记，工具不管理准备；法师只发
  法术书（6+2×(L−1)，两版同公式），不发 2024 Max Prepared；第三施法者（奥法骑士/诡术贼）
  v1 放弃。法术位不进表：dnd5e 按 progression 自动计算（含兼职混合规则），重复下发只会
  与系统漂移。
- full-list 职业（牧/德/圣/奇械）发 ability/progression/cantrips + fullList（见 2026-09-15 记录）；
  known 仅 2014 诗/术/契/游；book 仅法师。Actor Studio 的 2024 列照抄 2014 有误，其数值未采用；表数值
  以 dnd5e 5.3.3 两版职业 advancement 与 TCE 奇械实测为准。
- 配套引导：`arcane-content-catalog` 重写对齐现行工具（原稿写的是实验 fixture 的旧参数面：
  小写 class/subclass、classEligible 三字段、不存在的 foundry_content_detail；fixture 侧
  与自身工具一致，不动）；`arcane-actor-update` 新增工具流与数量契约（budget→候选→对账→
  回读，环位上限从 advance 后角色的 spellN.max>0 读）。character benchmark 公共 skill
  不再直接给法术书公式（原 6+2×(L−1)=14），让工具臂 spellBudget 的优势在评测中显形，
  不与历史报告求可比（用户裁决）。

### autoGrantedSpells 与 weapon 族 trait 池（2026-09-17）

- plan 新增 `autoGrantedSpells`：本次 advance 会经固定 ItemGrant 自动授予的法术清单
  （职业/子职业/种族链 ≤目标等级；ItemChoice 自选池不在其列）。月之术法案实证：术士
  known 6 自选撞上白送的 9 个，写入去重静默烧掉一个名额（granted 5 ≠ budget 6，卡面
  14 合法但少一个有效自选）。纯增量信息下发，harness 填值器排除、skill 教模型避开，
  回执 spellsBySource 的 subclass/race 桶口径不变。否决备选：oracle 容忍重合（把浪费
  合法化）；包数据改 ItemChoice（违背规则原文）。
- trait 选择池白名单加 `weapon:`：剑圣宗 L3 近战武器 21 选 1 实证（monk sweep 唯一红案，
  修后 10/10 绿）。下游零改动——expandTraitPool 经 `Trait.mixedChoices` 族无关展开、
  weaponProf 是集合添加幂等（无 0/1/2 踩踏语义，不入 default 模式重复选取守卫）、
  traitLanded 审计经 actorKeyPath 族无关解析。armor/saves/senses 仍落 uncovered，
  等矩阵案例驱动。

### 三环施法者 spellBudget（2026-09-17）

- 本条取代 2026-09-14 spellBudget 记录的"第三施法者（奥法骑士/诡术贼）v1 放弃"。实证缺口：
  扩展层扫描（`e2e-advance-matrix.mjs --subclasses-of fighter`）中奥法骑士落卡 3 环位
  0 环法照绿——环级法术在原生数据里无 advancement 载体（子职业 `system.spellcasting.
  progression="third"` 只驱动系统自动派生槽位），plan 无槽、表无行、oracle 无查。
- 全量核实：全世界 Item 包扫 `spellcasting.progression`，2014 仅奥法骑士/诡术师两个
  子职业引入施法，共用同一 PHB 三环表（wikidot PHB 转录逐行核对）；四象宗武僧等为气点
  施法无环位，正确不命中。2024 子职业无此配置（未调研形态，不下发）。
- 实现：plan 侧 `spellBudgetForClass` 收 subclassData，职业不施法而子职业 progression
  非空时按三环表下发 `known` + `source:"subclass"` + `maxSpellLevel`（progression 环位
  公式 `min(4, ceil(L/6))`）+ `spellListClassUuid`（法师列表，browse eligibility 回传
  它）；戏法不下发——走子职业自带 ItemChoice 槽，避免双口径。学派限制（EK 防护/塑能、
  AT 附魔/幻术、AT 固定 Mage Hand）是自然语言规则，以 `note` 提示不校验。法术选取复用
  additionalItems（known 语义），advance 侧零改动。

### subclass-uuid 候选池（2026-09-14）

- `choiceRequirements` 中 `valueFormat:"subclass-uuid"` 的要求现挂 `candidates`（uuid）+
  `candidateNames`（名称映射）。机制照 Actor Studio：扫合集 index 按 `system.classIdentifier
  === 职业 identifier` 过滤；但它用配置包列表（默认只有 `dnd5e.subclasses`），我们扫全部
  Item 包按 `type==="subclass"` 过滤——实测 2024 子职业住在 `dnd5e.classes24` 包内部、
  2014 全集在模块包（120 条，系统 SRD 包只有 12 条）。条目带显式 `source.rules` 且与职业
  规则版本冲突才排除，缺失规则字段的保留。
- skill 配套两段流程：先不带 subclassUuid 拿计划与候选池，定下后带它重调 list——子职业
  自身的授予/选择步骤（`subclass:` 前缀）才进输出，`actorAdvanceArgs` 才带上它。

### arcane-actor-update（2026-09-01）

- 由 `arcane-actor-images` 扩scope改名而来：头像/token 规则原样保留，新增人物条目授予。
- 法术、职业特性、专长等条目的默认来源是 arcane-dnd5e-2014-automation 模块的合集包
  （`game.packs` 中 `metadata.packageName === "arcane-dnd5e-2014-automation"`，id 已在真实
  世界实测确认）：条目数据必须与 pack 内文档一致，凭记忆手写会产生字段漂移；拿不到再回退
  `dnd5e.*` 自带包并报告来源，不打断流程反问。条目名中英双语，匹配必须兼容单一语言片段。
- 授予条目是常规页面写操作，遵循检查、最小修改、回读，不新增交互点。

### arcane-module-reader（2026-09-01）

- 交互预算由恒定 1 次上调为恒定 2 次：新增「图解提议」——每本模组资料库建成后，
  随最终报告末尾问一次要不要出几张关键图（报告不悬空等回答）；用户说要，再把
  Mermaid 图单独发一条消息进对话。上传同意的答案沿用、图解的答案不沿用：前者是
  信任决策，见过即知情；后者是每本模组各自的价值问题。重新导入不提议，最终报告
  附一句事后建议。
- 不教模型提取/阅读流程：建库时模型已通读全文，画图要不要再读由它自决。skill 只
  约束产物——图菜单（总览/骨架/线索/关系/拓扑，每张只回答一个问题）、每条边要有
  原文依据、≤15 节点、跨图同物同名。

### advance 回执 trait 落地审计（2026-09-16）

- v7 批次归因：B 组 NPC 扩展裸 eval 居高（B1 14 次、~54s）不是因为回执缺字段，而是
  模型看到 `traits.armor:[]`/`traits.weapons:[]` 无法区分"没授予"与"授予被原生丢弃"，
  花 8 次 eval 翻数据模型求证。dnd5e 5.3.3 的 NPCData 模型没有 `traits.armorProf`/
  `weaponProf` 字段（character 才有），怪物挂职业等级后护甲/武器熟练被原生静默丢弃。
- 决策：advance 提交后对所有 TraitAdvancement 已选值做落地审计——经
  `CONFIG.DND5E.traits` 的 actorKeyPath 定位目标字段（skills/saves/tool/languages 特判），
  字段不存在或值未落入即报 `TRAIT_GRANT_NOT_LANDED` 警告（按 code+value 去重）。
  skill 教义：收到即披露，不要回读数据模型求证，不要手工修补。
- 回执 `traits.tools` 同步修正为 `toolProf` ∪ `system.tools` 中 value≥1 的 key——NPC
  的工具熟练住在 `system.tools`，旧口径在 NPC 上恒为空。

### advance choices 槽位寻址（2026-09-16）

- `choices` 从共享桶（skills/tools/feats/abilityScore/languages/expertise 各键）改为槽位
  寻址：plan 的 `choiceRequirements[].key` 原样抄为 `choices.bySlot` 的键，一槽一值
  互不抢占；`subclass-uuid` 仍填顶层入参。实证（会话 01a0a8f6 五连拒）：职业 ASI
  （allowFeat）的 `take("choices.feats")` 盲抓共享桶第一个剩余值，把半精灵变体特性
  UUID 当职业专长消费，种族 ItemChoice 恒 `need 1, have 0`；共享键也无法表达职业 ASI
  与种族 ASI 两组不同加点（旧 spec backlog 已记）。本条取代 G1 记录的 fill 键约定与
  专精记录的 `choices.expertise` 独立键——机制决定（先熟练后专精、双层防护）不变。
- 混合 ASI（半精灵魅力+2 固定 + 2 浮动点）：fixed 由运行时并入 assignments——dnd5e
  原生只在 `options.initial` 下注入 fixed，我们不传 initial，旧代码直接丢 +2。plan 侧
  fixed 部分进 `automaticSteps` 摘要（`fixed ability bonuses: cha+2`），只向模型要浮动
  点；校验要求浮动点 total===points、每项 ≤cap、非 locked。
- 未知槽位写入前拒 `CHOICE_SLOT_UNKNOWN` 并列出合法槽位，取代 UNCONSUMED_CHOICE 警告
  （槽位寻址下值不可能"剩下"）；`fillAllocation` 聚合随之废除，`choicesTemplate` 给每个
  bySlot 键一个填空骨架（trait/池槽 `[]`、ASI 槽 `{ abilityScore: {} }`）。
- 回执 abilities 分解口径：race 列 = 种族 stepSet 的 ASI assignments 合计（含 fixed），
  asi 列 = 职业+子职业合计。D3 记录的"选择型种族 v1 走 SET 补终值"执行路径由本条收口。

### 跑团模式回执从简（2026-09-16）

- 用户裁决：战斗回执 = exec 返回值语义一行——返回值明确给出的数值（消耗、扣血）照说，
  没返回的（伤害/HP/状态变化）不复述，DM 在 Foundry 界面看得见，复述是噪声。
- 配套取消"执行后必读 turn 确认 HP"的固定步骤：下一次执行前的 turn 预读天然覆盖新鲜度，
  强制回读的唯一产出就是长回执。DM 追问具体数值时才读 turn 回答；聊天卡/提交响应仍不
  作为伤害事实。combat.md 中英版同步。
- 补充（同日）：回复不引用内部编号/协议代号/错误码（实证：agent 把 worldInfo 的
  summonDependency:"AUTO-001" 原样转播给 DM），能力不可用只在 DM 尝试时说明，不主动播报。

### 先读后写硬纪律（2026-09-16）

- 用户裁决：DM 是合作方，可随时绕开 agent 在 Foundry 里直接推进回合/改状态，agent 的
  回合归属记忆随时可能过时——包括本轮对话刚读过的。每条战斗指示先读 turn 再行动，无
  "刚读过还新鲜"豁免；不凭记忆拒绝 DM 指令或回答回合归属。动因实证：agent 凭上轮记忆
  以"仍是莫德雷德的回合"拒绝执行火球术并反问 DM——若 DM 已在 UI 推进，该拒绝建立在
  陈旧状态上。sys prompt 只写规则不写理由时模型会在记忆里走捷径，故新增独立章节把
  "为什么每次都要读"写明。combat.md 中英版同步。

### arcane-module-reader（2026-09-12）

- 给 DM 展示库中文档一律走 open_document（右侧阅读器），禁用系统 open/start 甩给
  Obsidian：Obsidian 是建库/编辑工具，不是展示途径。C 类默认行为，不占交互预算。
  实测中模型因"Obsidian 资料库"语境惯性优先调系统 open，故在 SKILL.md 与 prep
  system prompt 双侧写明，并把"文档请求=阅读器、不同步 JournalEntry"作为默认。

### arcane-fvtt-mods 本地模块包（2026-09-07）

- 本地完整模块 ZIP 是独立安装来源，不要求先发布到 mirror；用户内容留在本机。
- 交互预算最多两点：给文件、确认准确安装计划。已有文件和相同计划授权沿用；本地包未获镜像审核的信任说明并入计划，哈希/工具选择由 agent 处理。
- local-inspect 只读 ZIP，local-stage 锁定 id/version/bytes/SHA256 后复制、解压；复用 commit 的旧版本检查、备份和原子替换。包内 URL 不作为本次下载来源。
- 本地哈希只标识本次物料，不表示官方签名或再分发许可；用户包和完整描述不上传。该入口安装已装配产物，不编译原始内容或改写世界 Actor。

### arcane-fvtt-mods 离线构建（2026-09-07）

- 已准备 module bundle 的本地构建是用户明确请求的新产物生成，独立于安装计划。最多一次提供文件交互；输出临时路径和工具选择属 C 类，不增加构建确认。安装仍按既有本地包规则处理，不能用构建授权替代安装授权。
- bundle-inspect 只读身份与哈希，不宣称完整内容通过验证；bundle-build 锁定输入哈希并复用共享构建器，完整校验后生成新 ZIP。构建阶段不下载、执行内容脚本或更改既有 Foundry。
- 构建器源自锁定公开提交，依赖由仓库根 lockfile 固定并作为生成副本随 skill 携带。CI 与发布前比较文件哈希，禁止手工修补副本；原始游戏内容不随工具发布。

### arcane-world-import 世界导入云端（2026-10-03）

- 本地 FVTT 世界（目录/zip）→ MythicTable 云端战役的搬运是写操作，确认门走 dry-run 计划（世界/版本/迁移统计/各集合计数/资产与缺失/目标战役），用户一句放行；交互预算恒定 2 点（计划确认 + MT 账号密码），相同世界的相同计划授权沿用。
- 迁移引擎走 Path B：裸 Node 最小 stub 直载用户本机 `systems/dnd5e/dnd5e.mjs`（官方迁移代码离线执行），不在 skill 包内嵌 jsdom 全量点火；与 Path A 的逐文档深比 parity（1781+102+102 文档 0 差异）作为门槛存档。本机 dnd5e 缺失或比世界旧则明确拒绝并指路 arcane-fvtt-mods，不静默降级。
- `--create` 恒新建战役，绝不按名字复用既有战役（防重复导入叠数据）；`--campaign <id>` 并入既有战役是纯追加不去重，必须在计划里点名。
- MT 账号密码经 request_user_input 现收、`MT_PASS` 环境变量单条命令注入，不落盘、不进日志、不复述；写了一半的战役不盲目重试（软删后完整重导）。
- 导入面只含 T1+T2（文档 + 资产），聊天记录/世界设置/世界自有 compendium packs 不导入（二期）；vendored import-core/migrate/assets 与 mt-foundry-compat/web/ 保持 sha256 逐字节一致，升级随上游验收后同步。

### arcane-world-import / arcane-mt-packs 大厅 typed 工具（2026-11-11，r46）

- r46 起，r45 的 ROPC 与本地迁移脚本流程不再作为主路径或降级通道；世界与合集包统一走 mt compat 大厅的**原生 File + typed lobby tools**。文件只接受 prep cwd 与 Desktop 自有镜像缓存（realpath 围栏、普通文件、size/mtime + 流式 sha256），目录外路径直接拒绝，不做目录外授权。
- 大厅工具面固定 7 个：`map_lobby_import_start`、`map_lobby_import_job`、`foundry_lobby_campaigns_list`、`foundry_lobby_campaign_packs_get`、`foundry_lobby_campaign_packs_update`、`foundry_lobby_packs_read`、`foundry_lobby_packs_delete`；不引入 Code Mode、tool_search、裸 REST/eval 或通用文件选择器。
- `import_start` 是唯一导入写入口：内部完成文件绑定、inspect、计划与审批后启动一个 job，返回 `{jobId, plan}`；`import_job` 只做 status（可等待）与 cancel，轮询只报 phase/progress/currentItem/failureCount，完整报告只在终态返回。取消被接受不等于已停止并清理；导航/刷新/崩溃后 job 只标 indeterminate，不自动重放。
- 免密码：登录只由用户在面板内完成 Keycloak 流程，agent 不接触账号、密码、验证码或 token。旧版 dnd5e（< 5.3.0）与大厅同门拒绝并指引升级，不做 ROPC/本地脚本降级。
- 写操作（`import_start`、`campaign_packs_update`、`packs_delete`）沿用 App 现有 `maybeRequestApproval`，不新增权限级别或审批框架；拒批即零底层写。
- 合集库与战役选包分层：库删除用 `packs_delete`，选包增量用 `campaign_packs_update`。读模型 `revision` 只做 stale 检测（update/delete 前重读，不一致零写入），写后回读；选包更新保留未涉及的 refs、missing、ownerPid 与其它 enabledSources 字段，只 bump 一次 `packsRev` 触发 play 重拉。删除不级联 detach 引用。
- 世界导入按 `campaignName`（默认世界标题）判定同名：不存在则新建（`new`），同名且 ruleset 一致则复用并追加（`existing`），ruleset 不一致拒绝；没有单独 campaignId/合并参数不等于永远新建，重复导入不盲目叠加。
- 旧 App 通过 `minAppVersion: 0.9.0` fail-closed 留在 r45；r46 为 `revision: 46`。

### ArcaneMap 页面路由与登录后重试（2026-11-12，r47）

- `profile` 只区分 Foundry 与 mtcompat 产品档位，`activatedTools` 只表示该档位的工具面；实际调用前还要看 `page.path`、登录状态和游戏就绪状态。`lobby.html` 与 `/auth/**` 可展示，但 `world_status`、`map_page_eval` 和游戏读写工具只归 ready 游戏页。
- `LOGIN_REQUIRED` 时结束本轮，由用户在面板里登录；确认后重试原来的大厅操作，不用 `foundry_open` 轮询，也不用 `world_status` 检查大厅。大厅资源查询、导入和选包继续走对应 `foundry_lobby_*` 工具。
- Actor 与 compendium 工作先确认 ready 游戏页。复杂页面 JS 在 Foundry 用 `browser_evaluate`，在 mtcompat 的 ready `play.html` 用 `map_page_eval` 并读取 `touched/missing`；`foundry_screenshot` 只在页面 detected 后使用。
- 本地 FVTT 安装、运维、模组安装和模组世界建设流程不套用到奥法地图大厅：世界包归 `arcane-world-import`，个人内容包与战役选包归 `arcane-mt-packs`。

### 世界导入规则显式选择（2026-11-12，r48）

- 世界包与简介不能替用户决定规则，skill 也不写死 2014/2024 或 COC。新增只读 `foundry_lobby_rulesets_list` / 页面动作 `lobbyRulesetsList`，从当前部署的 `rulesets.mjs` 注册表返回 `{id,label,system,supportLevel?}`；每次世界导入先把当前实际支持项交给用户选择，战役创建后不可变，计划审批不能代替这项选择。
- `map_lobby_import_start` 对 `expectedKind:"world"` 与省略 `expectedKind` 的自动识别一律要求 `ruleset`，缺参在任何文件读取或大厅写入之前报 `INPUT_INVALID`，不再落入大厅默认值；传入值还必须命中当前规则列表，否则同样零写入拒绝。合集包不创建战役，保持不需要 `ruleset`。
- 世界导入交互预算由 2 点改为 3 点：本次规则选择、按需登录、导入计划确认；大厅 typed 工具由 7 个增至 8 个，r48 为 `revision: 48`。
- 奥法地图主入口为 `https://arcanemap.com/`。三个受信 origin 的 `/` 与 `/lobby.html` 在 `foundry_open` 导航前统一归一到 `/user-files/compat/lobby.html`，不得先按 Foundry 开放档加载再等待重定向；其它 origin 不做这项归一。
- “打开/连接奥法地图”的默认域名由 prep/combat 系统提示词直接约束，不单独维护路由 skill；世界导入和内容包仍分别使用 `arcane-world-import`、`arcane-mt-packs`。

### play → lobby → play 往返（2026-11-13，r49）

- 当前在 mtcompat play 页而任务需要大厅时，先一句话说明“会暂时离开当前游戏”，再调用无参数 `map_lobby_return({})`；这是说明不是提问，不新增交互点。离开游戏后要做的仍是大厅原有动作，交互预算不变（世界导入 3 点、内容包按原预算）。
- 回大厅只能走这个 typed action：不用 `map_page_eval`、`location.assign`、`ui.nav` 自造跳转，也不放宽 `foundry_open` 的同源/同 pathname 幂等（方案 A 已否决）。成功回执保留真实 `returnPlayUrl`（campaign 来自 play URL 的 `?campaign=`，不用 `game.world.id` 猜），大厅动作完成后 `foundry_open({url:returnPlayUrl})` 回原战役；已在大厅时 `alreadyInLobby:true`，直接继续。
- `completed` 与预期 `NAVIGATED` 都只表示导航已发起：Desktop 随后确认受信 lobby 且 auth/runtime/`__MT_LOBBY_SERVICE__` 就绪，agent 不把导航中断当可重放失败，不自动重放、不降级 eval。其余失败 `CAPABILITY_UNAVAILABLE`（旧前端无 action）、`LOGIN_REQUIRED`、`TARGET_CHANGED`、`JOB_INDETERMINATE` 照实报告并停止。
- 该工具仅 mtcompat prep：combat 与普通 Foundry 不声明，combat prompt 不改；世界导入与内容包继续沿用 `arcane-world-import`、`arcane-mt-packs`，不新增独立路由 skill。大厅 typed 工具由 8 个增至 9 个，r49 为 `revision: 49`。

### 用户点名文件的受控暂存（2026-11-21，r50）

- 用户明确给出本机文件路径并要求上传/导入，即授权 agent 读取并暂存**这个文件**，不再以文件位于 cwd 之外为由拒绝，也不要求用户手动复制。该授权不扩展到同目录其它文件，不新增提问。
- 保留 typed 工具只接受 prep cwd 与 Desktop 自有镜像缓存的 realpath 围栏，不改成任意路径直传，更不放开成任意目录扫描。目录外文件先用平台原生命令复制到 cwd 内本次任务专用子目录，禁止覆盖；核对源文件与副本的字节数及 SHA-256 一致，再传副本路径，源文件不动并在报告中说明副本位置。
- 只处理用户点名的普通文件，按通道校验 zip/图片/JSON 类型与大小；不复制整个目录、不读取无关配置或凭据、不用 shell 直接上传。本地暂存不替代大厅计划审批、ruleset 选择、登录或写操作审批。
- 图片上传上限与当前服务端一致调整为 32 MiB，场景 JSON 上限仍保持 10 MiB；不要求 Agent 为超过旧 10 MiB 上限的原图自行降采样。
- `arcane-world-import`、`arcane-mt-packs` 与备团图片/场景提示统一采用这套规则，r50 为 `revision: 50`，`minAppVersion` 保持 `0.9.0`。


### 多格式场景导入与物品能力边界（2026-11-23，r51）

- 新增 `arcane-scene-import`：地图是高频操作，自有提问为 0；同一个 `map_scene_import` 按扩展名处理 Foundry JSON、Universal VTT 和纯图片，正面示例覆盖三种输入。图片尺寸由真实解码决定，网格来自来源、用户显式输入或系统默认，不从图片猜网格；目录外文件仍只按 r50 的点名文件受控暂存。
- `arcane-actor-update` 补 NPC/PC 最小建档示例，图片统一使用 `foundry_image` 同步头像、原型与存量 Token，不再要求模型先手工搬世界 Data 文件。
- 新增 `arcane-item-update`：合集发现与 Actor 授予继续走 typed 工具；当前没有独立 `foundry_item_create`，自定义世界 Item 明确走来源克隆与原生 Document API，并回读类型、系统和实际归属，不虚构工具或把授予冒充世界创建。两个新 skill 的登录与写审批均沿用 App 既有流程，不新增交互点。


### 默认人物头像与日常日志（2026-11-24，r52）

- `arcane-actor-update` 把头像列为建档必要步骤：用户未指定且未明确要求保留原图时，必须主动从 `arcane-assets` 官方画库按种族、职业、装备与风格选图；未安装先用 `foundry_module_prepare` 获取。不得直接保留 dnd5e 系统包默认头像，只有用户明确保留/不换时才跳过。`arcane-module-to-fvtt` 同步该默认规则，不新增工具或交互点。
- 新增 `arcane-journal-update`：日常 JournalEntry 的创建、有限编辑、玩家 handout 权限和插图统一引导；文字页一次一页，编辑保留其它页面与字段。玩家 handout 才显式设 `ownership.default=2`，默认保持 DM 私有，不静默扩大权限。当前没有 typed journal 工具，使用 `map_page_eval` 原生 API，不虚构 `foundry_journal_create`。自有提问为 0，登录与写审批沿用 App 既有流程。

### 人物与日志的执行边界（2026-11-25，r53）

- 收窄 r52 的头像规则：只有新建/复制人物或用户明确要求新增、替换、修复图片时才选图；改名、加法术、升级和属性修改保持全部既有图像。默认仍是头像、原型与存量 Token 同图同步，但用户明确只改一个字段时，先上传取得持久路径，再用原生 Document API 做字段级更新，不用默认 Actor 应用覆盖其它图像。
- 修正 r52 的画库获取语义：`foundry_module_prepare` 只解析镜像与下载信息，不下载、不安装。已可读取的模块图片使用 `modules/arcane-assets/<index.file>`；否则将 ready 返回的 ZIP 下载到本次备团目录，核对 size/SHA-256 后解压选择，以 cwd 相对 `sourcePath` 上传，不把本地模块安装冒充奥法地图资源就绪。按 index 的语义字段选择真实 PNG/JPEG/WebP，原始 SVG 不进入 `foundry_image`；模组导入复用同一配图流程。
- 日志正文明确为 HTML，提供包含标题、重点和列表的正面示例；mtcompat 用 `map_page_eval`，原生 Foundry 用异步 IIFE 形式的 `browser_evaluate`。续写采用 `text.content` 字段级更新并保留旧页，多页仍逐页创建。DM 私有、Observer 可查看和玩家端弹窗展示是不同状态，不相互冒充。
- 回归不再只有关键词：两段日志示例都在 mock Document API 上实际执行并校验 HTML；现有模型 benchmark 新增普通修改保图、只换角色卡头像时保留 Token、DM 私有日志、玩家 handout 和续写保留原页的世界状态验收。常规提问仍为 0，登录与写审批沿用 App 既有流程，不新增工具。

### Map 自有 API 发现与轻量调用（2026-11-25，r54）

- Map 只声明自己的操作、参数 schema、示例和 `action/workflow/job` 执行语义，不登记 Desk 工具名或 Desk 暴露策略。Desk 自己的工具仍由模型工具列表、`activatedTools` 与 skills 发现。新增固定 `map_api_search` / `map_api_call` 仅用于 Map 自有轻量、同步、JSON action；workflow/job、本地文件和复杂工作流继续走既有专用通道，通用调用在 Desk 与 Map 两侧均 fail-closed。
- 新增 `arcane-world-create`：空白创建走 Map `lobbyCampaignCreate`，UI 与 agent 共用规则回执校验、默认封面、规则落档和 CoC 门禁。规则选择、登录与创建审批沿用现有边界；先查同名，成功后回读，partial/indeterminate 只按战役 id 对账，不重建、不盲删。ZIP 世界导入继续 `arcane-world-import` 的 start/job，场景导入继续 `map_scene_import`，不与通用调用混合。
- mtcompat 原生 API 回退在人物、物品、日志 skill 中分别补 `map_api_search` 的 `game.actors` / `game.items` / `game.journal` 前缀；声明面与可调用操作分开解读，不能把查不到 `JournalEntry` 当成不支持，也不能把 surface 条目当 Desk 工具名。统一路由规则由 Desk 蒸馏段持有，Map 不反向耦合。
- 回归包括 Map 操作元数据无 Desk 路由、job 零写入拒绝、共享创建回滚/partial、真实 Chromium 空白创建，以及 Desk 搜索/审批/partial 单测；skill 发布校验覆盖新 skill 与查询前缀。

### 大厅总则与专项路由（2026-11-25，r55）

- 新增 `arcane-mt-lobby` 作为所有大厅写操作的基础 skill：负责登录与 play↔lobby 导航、Desk 与 Map 各自的能力发现、action/workflow/job 分流、规则选择、审批、回读和不确定结果对账。它不是“提到奥法地图就全部加载”，而是 description 负责发现，mtcompat 蒸馏段额外保证大厅创建、导入、选包和删除前必读。
- `arcane-world-create` 只保留空白创建的同名检查、规则选择、`lobbyCampaignCreate` 调用和 campaignId/playUrl 回读；`arcane-world-import` 继续世界 ZIP 长程 job；`arcane-mt-packs` 继续个人内容包库与战役选包的专用语义。三者链接总则而不复制大厅通用原则，避免合集包任务漏掉统一路由。

### Map 工具通用化与命名（2026-11-25，r56）

- 大厅轻量操作统一走 `map_api_search` / `map_api_call`：规则列表、战役读取/创建/改名/删除、成员列表/请离、个人库与条目读取、战役选包和删除。删除类操作通过 `preview:true` 先取影响预览，再审批执行；revision 过期、名称不匹配和 job/workflow 均零写入拒绝。封面上传仍是独立文件 workflow，不在本轮通用化范围。
- 独立 Map 通道只保留 `map_lobby_return`、`map_lobby_import_start`、`map_lobby_import_job`、`map_scene_import`、`map_page_eval` 与两个通用 API 工具。普通 Foundry 不支持的 `foundry_lobby_*`、`foundry_scene_import`、`foundry_page_eval` 不再作为模型可见的平行工具面。
- 不保留 `foundry_lobby_*` / `foundry_page_eval` 兼容别名。按实际 release 核对：0.9.0-78def2f7 的 Map 支持只经内部试用；上一个纯 FVTT 版本 0.8.0-dea6b56c 不含这些工具，本次改名不影响该版本用户体验。隐藏别名也不能保证真实 LLM 调用未激活工具，故删除旧专用实现，只保留 `map_api_call` 与上述专用通道。
- `arcane-mt-packs` 的列表、条目预览、选包和删除全部改为 `map_api_call` 加操作 id；合集 ZIP 仍走 `map_lobby_import_start` / `map_lobby_import_job` 长程任务，不经过通用调用。

### 大厅渐进披露与 eval 页面硬边界（2026-11-25，r57）

- 真实 LLM 验收发现：模型只读专项 skill 就并行调用页面工具，未读大厅总则，并把当前 dev 页面换成公共主入口。`arcane-world-create`、`arcane-world-import`、`arcane-mt-packs` 与总则现在明确要求在任何页面/工具调用前先用原生 `read` 加载 `arcane-mt-lobby/SKILL.md`；已有 mtcompat 页面时复用当前 origin，不把默认公共域名当成强制目标。
- 登录页与大厅不得执行页面 eval 不再只靠提示词：`map_page_eval` 在审批前检查真实页面分类，非 ready play 一律 `PROFILE_MISMATCH`，零审批、零页面派发。`LOGIN_REQUIRED` 的错误指引同步禁止 lobby/auth eval，防止用读取登录表单绕过登录边界。

### 日志私有创建、事实边界与画库兜底（2026-11-25，r58）

- 真实 LLM 验收发现 Map 构造器给省略权限的 JournalEntry 补 `default:3`。Map 另修默认值为 NONE(0)；Desk 两种运行时的创建示例都显式传 `ownership:{default:0}`，handout 才改成 2，保证第一笔写入就符合用户指定范围，不依赖事后补救。
- 事实记录只能做语言组织，环境痕迹、程度、时间和因果推断也属于新增事实；用户没有要求创作时不补写。交互预算不变。
- `arcane-assets` 是 `tanis90/arcanedesk-fvtt-mods` 的第一方正式模块，镜像未收录不代表不可用。按名称查询失败后改用仓库 URL 解析一次，再读第一方 manifest 的正式 download；仍走备团目录下载、实际 SHA-256、解压索引与 typed 图片工具，不增加提问，也不以默认图代替完成。
- 真实矩阵补参：advance 的 readRef 必须包含 items 投影；授予条目的 uuid 与 packId+entryId 二选一。物品 skill 区分真实 Document 与 plain-object 合集投影，后者直接复制 JSON 数据。人物、物品、日志任务在蒸馏段和专项 skill 都要求先读对应领域，混合任务逐份加载，不让物品 skill 代替日志流程。

### 自定义内容接入车卡器（2026-11-27，r59）

- 新增 `arcane-builder-source-attach`：路由“先创作世界 Item，再发布为用户合集并给战役选包”。内容创作仍归 `arcane-item-update`，大厅边界归 `arcane-mt-lobby`；本 skill 只负责发布链与回执对账。交互预算 0，dry run 由模型自行决定，不设人工审批。
- 模型只看见 `map_builder_source_attach` 一个工具：输入 `{sourceUuids[1..20],moduleId?,title?,version?,dryRun?}`，`moduleId` 缺省 `homebrew-<campaignId>` 且禁止 `user-`；不暴露 planRef、apply、packId、revision、ZIP 或 dump。工具内部走 Map 的 `builderSourcePlan` 与大厅 `builderSourceImportStart`，选包复用 `lobbyCampaignPacksGet/Update`，回 play 复用 `foundry_open(returnPlayUrl)`。
- 四态严格区分：任何 entryFailures/assetFailures、选包未完成或回读失败都只能 `partial`；导航/超时/job 未知为 `indeterminate`；写入前失败为 `rejected`。partial/indeterminate 带 jobId 或 operationRef，引导 `map_lobby_import_job` 与选包对账，禁止自动重放；revision 漂移只重读选包，不重跑导入。
- 回读是 play 页固定只读脚本：`__MT_REGISTER_USER_PACKS__`、`game.packs`、`fromUuid`、身份 identifier 与法术 `spellClasses` 标注；模型输出不含 dump、文档全文或 base64。真实玩家建卡/升级/战斗不冒充验收。
- 数据规范以 `references/userpack-data-spec.md` 随 skill 自包含分发，覆盖五种 advancement 根 Item、法术列表、装备组与 CoC 技能/职业；不运行时依赖 Map 仓文档。大厅新增 action 不进入旧部署的 preflight required 集，避免新工具阻断既有大厅工具。

### 跨来源职业与子职业组合（2026-11-28，r61）

- Map 前端允许系统职业、用户包职业与不同 homebrew 包中的子职业按 `classIdentifier + rules` 组合。Desk 侧不新增工具、不改 `map_builder_source_attach` 的输入输出形状：不暴露 classUuid/packId/rules 等模型技术参数，父职业不进 `sourceUuids`，由工具当外部依赖处理。
- 内容规则进 skill：全新职业用唯一 `system.identifier`，其子职业用同一 `system.classIdentifier`；给系统/他人包职业加子职业时只发布子职业、特性与法术，不复制主职业、不改他人职业文档、不写他人模块，也不以直接写 Actor 代替发布。发布目标恒为调用者自己的 `homebrew-<campaignId>`。
- 回读口径不变：身份候选只看本次发布的根按 `_id + pack` 是否进入 `listChoices`，不要求父职业在本包；法术按 `classIdentifier + 本包 packId` 检查，外部职业标识不会被误拒；引用闭包只拒绝本包未解析引用与残留世界 UUID。四态与“不得伪装 completed”的边界原样保留。
- 规则版本属于作者数据：跨来源内容要在子职业、特性与法术上写目标职业的 `system.source.rules`。漏写时回读可能落到另一规则面，把正确发布误报成 `partial`；处理方式是补字段后用同一 moduleId 重发，不新增参数、不另建包。
- 判断依据：现有 `src/main/builder-source.js` 的规划归一、身份期望、法术检查与状态机对跨包关联没有硬编码包约束，因此本轮只补 skill、路由、文档与聚焦测试（静态锁跨包指引、唯一 identifier、禁止改他人包/复制职业绕行、schema 未新增字段），不"为改而改"。
- skill bundle revision 单调递增到 r61。

### arcane-fvtt-mods 计划确认门与发现流搜索降级（2026-11-29，r62）

- 单个 mod 的安装/升级恢复计划确认门：下载载荷、写入 Data、停服重启之前先摆出计划（装什么、准确版本与体积、SHA256 有无、备份位置、Data 目标完整路径、停服重启与自动启用），用户一句"可以/继续"放行；更新表已展示准确版本与体积、用户看后说"升级/全部升级"或点名某个包，即为对该计划的确认，不重复追问。理由：主文件与 install.md 写成"告知、不等待批准"，与 updates.md / local-module.md / demo-world.md 的既有确认门以及第 4 节不一致。
- 修订 2026-10-22 的发现流：第一步 web_search 改为"可用时才做"。搜索未配置或调用失败时，直接用用户给的名字或 URL 调 `foundry_module_prepare`，由 `candidates` 消歧；GitHub 加速前缀同理，搜不到就如实报告并停在该步，不凭记忆写前缀。理由：联网搜索是可选能力（系统提示写明"已配置时可用"），不应成为装 mod 的硬前置。
- 镜像未收录包的一次大白话风险提示与计划确认合成一次问完，"只提示一次"的既有纪律不变。经 `arcane-fvtt-setup` 全新安装流程装 Demo 时，Demo 仍并入 setup 的那一次安装计划确认。
- skill bundle revision 单调递增到 r62。

### 条目来源取消预设路径（2026-11-29，r63）

- 修订 2026-09-01 与 2026-09-26 的来源优先级：skill 不再规定"默认从 arcane-dnd5e-2014-automation 拿，拿不到才回退 dnd5e.*"，相关的按类别选包清单一并删除。条目来源统一先按 `arcane-content-catalog` 的分工用 browse/search 定位，browse 带上目标角色或模组的规则版本；"模块包优先"由 browse 去重内置，不再写成手工路径的指示。理由：该优先级定于发现工具出现之前，本意是"不凭记忆手写条目"，不是版本选择；browse 已覆盖同一需求且认规则版本。
- 保留原意"条目数据一律从 compendium 文档拷贝，不凭记忆手写"。目标规则版本里没有的条目如实报告或记进偏差清单，不换版本顶替（修订 dnd5e-pitfalls.md 原来的"miss 后换 rules 重试"）。
- arcane-world-create 的交互预算写明恒定 1 点：规则选择；登录与创建审批沿用 App 既有流程，不计入预算。
- skill bundle revision 单调递增到 r63。

### 文件读取独立成 skill：arcane-file-reader（2026-11-29，r64）

- 新增 `arcane-file-reader`，作为所有非纯文本文档的解析入口：PDF、Word（.docx）、Excel（.xlsx/.xls，含角色卡）一律优先用 MinerU（`mineru-open-api`）解析成 Markdown。skill 写明它现已支持这些格式、直接调用，不许退回手工解析（解压 xlsx、Excel COM、另存 CSV）。理由：MinerU 的准备、上传同意、Token 与排障原先只写在 `arcane-module-reader` 里，Excel 角色卡这类文档没有任何解析指引。
- 「那一次提问」（上传同意）与 MinerU 的安装、Token 持久化、排障原样迁入新 skill，预算恒定 1 次；`arcane-module-reader` 只保留分章建库，自己的预算恒定 1 次（图解提议），读模组 PDF 时合计仍是 2 次，规则不变。
- 解析后的去向写在路由表里：模组 PDF 转 `arcane-module-reader`，角色卡转 `arcane-actor-update`，其余直接阅读回答。纯文本与图片直接 `read`，不过 MinerU。
- 系统提示（cn 与 intl）各加一条路由：读 PDF、Word、Excel 先读 `arcane-file-reader`。
- skill bundle revision 单调递增到 r64。

### 写回执与持久化验收分层（2026-12-08，r68）

- 本条取代 2026-09-15「发现工具三分」记录中的「写路径回执即对账」，以及 D3「receipt 即终态」的写后验收口径，不改写原记录：写工具的 `completed` 只表示当前页面 runtime 内执行完成；`verification` 是当前运行时终态，不是刷新或新会话后的持久化证明。回执顶层统一带 `durability:{status:"not-verified",verificationScope:"current-runtime"}`（已有值不覆盖；`rejected` 不带该字段）。
- 当前运行时对账（字段是否落地、数量、warning）继续以回执为准，不要求普通每次写入都刷新页面。需要证明持久化时（交付、刷新或新会话验收），在导航或新会话后用 `foundry_actor_get` 重新读取目标文档，并与回执逐项核对；不得把页内 verification 冒充 persisted，也不自动刷新、重开页面、重放写入或给每次写操作加隐式导航。
- skill 与工具描述同步改写：`arcane-actor-update` 区分当前运行时执行对账与最终持久化验收；`foundry_actor_advance` 的 preservation 等字段只用于当前运行时对账，持久化验收需新文档读取。真实 E2E 在 advance 同页对账后增加刷新/新文档 actorRead 硬断言（level、class/race Items、HP 与回执一致），防止旧「页内 5 件、刷新 0 件」回归。
- skill bundle revision 单调递增到 r68。
