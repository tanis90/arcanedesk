# Midi-QOL 与 DAE 跑团自动化速查（Live Play 参考）

本附录供 `arcane-live-play` 在世界启用了 `midi-qol` / `dae` / `arcane-dnd5e-2014-automation` 时快速排障与构造临时增益效果使用，**不替代结构化 `foundry_execute_action` / `foundry_conditions_set` 主路径**。

## 1. 现场四条事实核查（出招前必看 `play_context(view="turn")`）

1. **倒地/死亡目标过滤**：先看目标 `hp.value <= 0` 或状态含 `"dead"` / `"defeated"` / `"unconscious"`；除非专门补刀或治疗，不要继续把普通攻击打在已倒地尸体上。
2. **命名友方识别（勿只看 `disposition`）**：部分中立/友方 NPC Token 在场景上可能沿用了默认敌对边框（`disposition: -1`）。出招或选 AoE 落点前核对 Token 名称与 DM 交待的阵营关系，避免误伤友军。
3. **2024 施法槽限制**：2024 规则下同一回合内最多通过**消耗法术位**施展一发法术（戏法、不耗法术位的反应/物品充能不计入此限）。
4. **Linked PC（`actorLink: true`）数据归属**：玩家角色 Token 的 HP、法术位与状态直接住在 `token.actor` 上，不要手工改写 `token.delta`。

## 2. 阻塞弹窗检测（避免动作卡在未点击的豁免/反应窗口）

当原生或 Midi-QOL 结算长时间未推进、怀疑客户端弹出了等待点击的豁免/反应/伤害确认框时，可用一次只读脚本列出当前打开的窗口标题与按钮（只返回纯 JSON，不返回 DOM/Application 实例）：

```js
const openApps = [];
for (const app of Object.values(ui.windows ?? {})) {
  openApps.push({ id: app.appId, title: app.title, cls: app.constructor?.name });
}
if (foundry?.applications?.instances) {
  for (const [key, app] of foundry.applications.instances.entries()) {
    if (app?.rendered) openApps.push({ id: key, title: app.title, cls: app.constructor?.name });
  }
}
return { openApps };
```

看到阻塞弹窗时直接向 DM 说明当前等待确认的窗口名称，由 DM 或既定交互决定，不盲目重放动作。

## 3. 区域模板（`placed-template`）配合说明

- `foundry_execute_action` 对 `placed-template` 类动作不传 `targetTokenUuids`，提交后由 DM 在画布上落放测量模板。
- 若在纯原生脚本排障时需验证活动能否正常生成测量模板，可用 `dnd5e.canvas.AbilityTemplate.fromActivity(activity)` 检查返回预览对象（不自动替 DM 落盘，除非 DM 明确给出圆心像素坐标要求代放 `scene.createEmbeddedDocuments("MeasuredTemplate", [{ t: "circle", x, y, distance: 20, user: game.user.id }])`）。

## 4. DAE / Midi-QOL 临时战斗增益（`ActiveEffect` 常用键）

需要给角色挂“下一次攻击具有优势”或“持续到本回合结束的护盾/加值”且 `conditions_set` 标准状态不足表达时，可在 `actor.createEmbeddedDocuments("ActiveEffect", [...])` 中使用标准键：

```js
await actor.createEmbeddedDocuments("ActiveEffect", [{
  name: "星辉助力（下次攻击优势）",
  img: "icons/magic/light/explosion-star-small-blue-yellow.webp",
  origin: actor.uuid,
  disabled: false,
  duration: { rounds: 1, turns: 0 },
  flags: {
    dae: { specialDuration: ["1Attack"] },
  },
  changes: [
    { key: "flags.midi-qol.advantage.attack.all", mode: CONST.ACTIVE_EFFECT_MODES.CUSTOM, value: "1", priority: 20 },
  ],
}]);
```

常用 `flags.dae.specialDuration`：`"1Attack"`（下次攻击后自动移除）、`"1Hit"`（下次命中后移除）、`"turnStart"`（自身下回合开始）、`"turnEnd"`（自身本回合结束）、`"isAttacked"`（被攻击后）。未安装 DAE 时依靠 `duration: { rounds: 1 }` 正常按轮次到期。
