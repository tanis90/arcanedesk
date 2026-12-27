---
name: arcane-live-play
description: 在 Foundry（/game）或奥法地图（mtcompat play）跑团中读取现场与动作、执行动作、推进回合、设置状态，以及临时开战（克隆怪物 Actor、按坐标落怪、拉入战斗轮投先攻）时使用。读取运行态、执行战斗指令与突发遭遇开战走本 skill。
---

# 现场跑团（Live Play）

## 读取顺序与不变量

- 首次需要能力（动作定义）时先调用一次 `foundry_static_context`：有进行中战斗取全部参战 Token，否则取当前 Scene 全部 Token（含隐藏与未选中）。不逐角色查询、不分页、不按队伍过滤。保存完整手册，后续只读动态状态，不反复读取能力定义。
- 战斗首次执行的顺序固定为 `foundry_static_context` → `foundry_play_context(view=turn)` → `foundry_execute_action`；后续省去 static。读取手册会清除之前的回合证据，因此即使先读过 turn，读手册后也必须重新读 turn 再执行。切 Scene、开始或结束战斗、或工具明确报告手册失效时按需重读一次。普通 HP、法术位、状态和回合变化不需要重读手册。`availableActionIds` 是已发现能力的稳定 `actionRef`，直接用于 `foundry_execute_action`。
- **每条战斗相关指示都按“先读 turn、再行动”执行**：每次 `foundry_execute_action` 前必读 `foundry_play_context(view=turn)`，没有“刚读过还新鲜”的豁免。以读到的一手状态为准行动与回答，不凭记忆拒绝 DM 指令或回答“现在轮到谁”。手册（static）只有能力定义，永远不代表当前回合状态；DM 是合作方，随时可以在 Foundry 里直接推进回合或改变状态。
- 非战斗已有有效手册时，从手册选能力直接执行。战斗中只操作当前行动者。需要推进回合时仅在 DM 明确要求后传 `advance=true`，非战斗不传。
- `foundry_conditions_set` 直接设置/移除状态与结束专注；明确状态指令直接调用，无需先读状态。世界文档目标与现场目标不能混在同一次调用里。

## 执行合同

- 单次使用 `actionRef`、可选 `targetTokenUuids` 和 `input`。战斗可用同一角色的 `actions` 序列；每项参数独立。非战斗一次一个动作，召唤必须单次；召唤新协议不可用时工具会在扣费前说明，不能换旧协议或重复尝试。
- native self 动作不传目标；`selected-targets` 使用精确 `targetTokenUuids`。
- `placed-template` 不传目标，由 DM 在 Foundry 放置模板；需要时给出具体操作提示。
- 易容术、敲击术等叙事法术可以只记正确消耗，由 DM 决定结果；门、锁等无需创建实体。`resolution=narrative` 明确只记录施法，不结算伤害或放置。
- 普通攻击由既有系统/Midi 流程处理，不自动开战，不替 DM 判断惊袭、优势、站位或战术。
- 只有动作 `input.optional` 列出了 `input.attackRollMode`，且 DM 明确声明时才填写 normal/advantage/disadvantage；“normal” 与省略等价，不取消 Foundry 自动施加的效果。批量攻击的模式写在 `actions[i].input.attackRollMode`；只有明确针对所有攻击才复制。作用域不清楚时先问 DM。
- `selections` 值必须来自手册所列选项，不得根据收益替 DM 选择。
- `declaredRiders` 仅沿用手册已列出的能力，逐击声明；同类消耗冲突由工具拒绝。命中才扣位的 rider 不预扣；升环只按 DM 明确要求填写 `spellLevel`。带 `requiresArtifactId` 的既有增益 rider 会提前列出，当前是否生效看轻量现场的 `activeBuffRiderIds`；未生效时不能声明。
- 不新增职业动作、反应/插入流程、仪式计时、世界时间或自主专注清理。DM 明确说结束专注时调用 `foundry_conditions_set`。
- `rejected` 保证无世界副作用，修正明确问题后可再次执行。`partial`/`indeterminate` 禁止重放原请求、补扣或换执行路径；说明已确认与未确认部分，需要时查原 `operationRef`，让 DM 决定后续。原生执行后不能因为超时再转 narrative；可选动画失败不代表施法位扣除失败。不把聊天卡或提交响应当最终伤害事实；DM 追问具体数值时读 turn 回答，不主动复述。

## 临时开战：极速刷怪与拉入战斗轮（1 Actor 多 Token + 一次开战，总步数 ≤ 8 步）

临时开战（伏击、踹门突发遭遇、DM 说“快刷 N 只某怪并拉入先攻追踪器”）追求**极速敏捷**（不建无关日志/本地文件、不重复克隆多份同名 Actor、不无故截全屏图）：

1. **复用或单次复制 1 个怪物 Actor**：先用 `foundry_content_search({ query: "<怪物名>", documentType: "Actor", scope: "world" })`（中文或英文）查世界是否已有有效怪物 Actor（`hp.max > 0` 且带攻击动作）；世界已有直接复用它，没有则从合集 `foundry_actor_create({ source: { kind: "compendium", packId, entryId }, name })` **只复制 1 个**怪物 Actor（怪物 `prototypeToken.actorLink` 默认 `false`，**刷多只同种小怪绝不要重复调多次 `actor_create` 造多份重复 Actor！**）。
2. **单次 `foundry_scene_apply` 批量落齐全部 N 个 Token**：先读一次目标场景拿 `readRef` 与场上已有 PC Token 列表（注意核对 PC 实际所在的场景，若存在空的 `默认场景` 而 PC 在遭遇场景上，在有 PC 的遭遇场景操作），再用**一次** `foundry_scene_apply` 的 `tokens.create` 把 N 个怪物 Token 摆在指定位置附近的相邻格心（如入口 `(600, 400)` 附近摆 `(600, 400)`、`(700, 400)`、`(650, 300)`，既不完全重叠在一个像素点，也保持在目标点 `±100px` 内）；隐藏侧翼设 `hidden: true`。**每个 Token 都带同一个真实 `actorUuid`。**
3. **单次脚本创建 Combat 并拉齐 PC + 新怪（Foundry 与奥法地图双端通用，创建时直接传 `active: true`，不调 `combat.activate()`）**：

```js
const scene = game.scenes.get("<sceneId>");
if (!scene.active) await scene.update({ active: true });
const combat = await CONFIG.Combat.documentClass.create({ scene: scene.id, active: true });
const tokenIds = ["<pcToken1>", "<pcToken2>", "<mobToken1>", "<mobToken2>"];
const combatants = tokenIds.map(id => {
  const t = scene.tokens.get(id);
  return { tokenId: t.id, sceneId: scene.id, actorId: t.actorId, hidden: Boolean(t.hidden) };
});
await combat.createEmbeddedDocuments("Combatant", combatants);
if (typeof combat.rollAll === "function") await combat.rollAll();
if (typeof combat.startCombat === "function") await combat.startCombat();
return { combatId: combat.id, active: combat.active, combatants: combat.combatants.map(c => ({ name: c.name, tokenId: c.tokenId, initiative: c.initiative })) };
```

在桌面端 Foundry 用 `browser_evaluate` 包装为异步 IIFE；在 mtcompat `play.html` 用 `map_page_eval` 并读取 `touched/missing`。若上面脚本返回值已确认 `active: true` 与全员 `combatants`，即可直接简明回复完成（无需再多跑额外截图或探查）；若紧接着要代出招，读 `foundry_play_context(view=turn)` 按执行合同操作。
启用了 Midi-QOL / DAE 时的阻塞弹窗自检、区域模板与临时优势 `ActiveEffect` 写法见 [references/midi-dae-automation.md](references/midi-dae-automation.md)。

## 收尾

- 战斗回执只报返回值明确给出的数值；没返回的由 DM 在 Foundry 界面看。
- DM 询问易混通用规则、状态、武器精通、环境危害或专长裁定（尤其 2014 PHB vs 2024 XPHB 差异）且当前工具面含 `content_5e_fetch` 时，直接调用 `content_5e_fetch({ action: "rule"|"feat", name, ruleset: "2014"|"2024"|"both" })` 按原文裁定，不凭记忆混入旧版或测试版规则。
- 战斗结束、切 Scene 或角色变更后，下次需要能力时重读一次 `foundry_static_context`。
- `partial`/`indeterminate` 先读 `foundry_play_context(view=turn)` 对账，再决定是否重试；不自动重放。

---

<!-- target adapter: desktop -->

## 桌面端（ArcaneDesk）工具对齐

- 上下文：`foundry_static_context` → `foundry_play_context(view="turn")`；执行：`foundry_execute_action`；状态与专注：`foundry_conditions_set`。
- 临时开战：`foundry_actor_create` 建/克隆怪物 → `foundry_scene_apply` 的 `tokens.create`（带真实 `actorUuid`）→ 创建 `Combat` 并投先攻（`browser_evaluate` / `map_page_eval`，创建时设 `active: true`，不调 `combat.activate()`）。
- 回复只报返回值明确给出的数值；不把聊天卡或提交响应当作伤害事实。
