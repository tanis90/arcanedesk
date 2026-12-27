## CLI 命令与 JSON 契约（arcane-cli-live-play）

Foundry（`/game`）与奥法地图（`play.html`）双端通用。读命令不要求 GM；`execute-action`、`execute-turn`、`conditions-set`、`page-eval` 写命令要求 GM 与 `--yes`。

```bash
arcanedesk-cli static-context [--token-uuid <uuid>] [--action-query <text>] [--offset <n>] [--limit <n≤100>] [--out <file>] [--target-url <page-url>]
arcanedesk-cli play-context [--view current|turn] [--token-uuid <uuid>] [--action-query <text>] [--offset <n>] [--limit <n≤100>] [--out <file>] [--target-url <page-url>]
arcanedesk-cli battle-context [--out <file>] [--target-url <page-url>]
arcanedesk-cli turn-context [--out <file>] [--target-url <page-url>]
```

- `static-context` 是动作定义视图；`play-context` 是当前回合与可用性视图。默认投影：`contextRef`、`scope`、`turn`、`combatants`、`total/offset/limit/nextOffset`、`actions`。
- 分页只作用于扁平化 action 条目（默认 50，最大 100）。用 `--token-uuid` 过滤，`--action-query` 对 `actionRef/id/name/itemId/activityId` 做大小写无关子串匹配。
- `play-context` 的 `staticContextValid` 为 false 时返回 `STATIC_CONTEXT_STALE`，重新读 static/play。
- `battle-context`/`turn-context` 完整内容只经 `--out`；无 `--out` 且超 32 KiB 返回 `OUTPUT_TOO_LARGE`。

### 执行动作

```bash
arcanedesk-cli execute-action --action-ref <ref> --yes [--target-token-uuid <uuid>] [--input-file input.json] [--resolution auto|narrative] [--advance] [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli execute-action --actions-file actions.json --yes [--target-token-uuid <uuid>] [--resolution auto|narrative] [--advance] [--out receipt.json] [--target-url <page-url>]
```

- 固定顺序：`static-context` → `play-context --view turn` → `execute-action`；后续省去 static。**每次 `execute-action` 前必读 `play-context --view turn`**（先读 turn 再行动）。
- `--resolution auto|narrative` 按动作资源选择；`--advance` 仅在用户明确要求推进回合时使用。
- 回执投影 `status/code/actorUuid/sceneUuid/revision/steps/warnings/verification/recovered/durability`；`partial`/`indeterminate` 映射为 `retry:false`，先读 `play-context` 对账，绝不自动重放。

### 回合与状态

```bash
arcanedesk-cli execute-turn --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli conditions-set --mode combat --json-file conditions.json --yes [--out receipt.json] [--target-url <page-url>]
```

`conditions.json`：`{ "targets": [ { "kind": "token", "tokenUuid": "Scene.s1.Token.t1" } ], "conditions": [ { "key": "prone", "active": true } ] }`；`kind: "selected"` 返回 `INPUT_INVALID`。

### 临时开战（1 Actor 多 Token + `page-eval --script-file`，总步数 ≤ 8 步）

1. 先用 `content-search`（`{ "query": "", "documentType": "Scene", "scope": "world" }`）定位 `active: true`（或场上 PC 所在）的 `sceneUuid`，并 `scene-read --scene-uuid <uuid> --include "tokens"` 拿场上 PC Token。
2. 查世界是否已有该怪物（`content-search` `scope: "all"`）；若世界尚无则用 `actor-create` 从合集**只复制 1 个**怪物 Actor（`prototypeToken.actorLink` 默认 `false`，**刷多只同种怪绝不要建多个重复 Actor**）。
3. 用**单次** `scene-apply` 的 `tokens.create` 把全部 N 个怪物 Token 落在目标坐标 `±100px` 内的相邻不重叠位置（都传同一个 `actorUuid`）。
4. 用**单次** `page-eval --script-file ambush-combat.js --yes` 启动 Combat（创建时直接传 `active: true`，不调 `combat.activate()`）：

```js
// ambush-combat.js (page-eval：/game 与 mtcompat play.html 双端通用)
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

```bash
arcanedesk-cli page-eval --script-file ambush-combat.js --yes [--target-url <page-url>]
```

- 上述 `return` 已回传 `active` 与全体参战者先攻时，无需再额外截图或翻源码；需要继续代出招时再读 `play-context --view turn`。Midi-QOL / DAE 自动化排障见 `references/midi-dae-automation.md`。
- DM 询问通用规则、状态、武器精通、环境危害或专长裁定（含 2014 vs 2024 对照）时，免 CDP 离线/直连调用 `arcanedesk-cli content-5e-fetch --action rule|feat --name "<主题>" --ruleset 2014|2024|both` 查权威原文，不凭记忆猜测。

### 错误速查

| code | 处置 |
|---|---|
| `STATIC_CONTEXT_REQUIRED` / `STATIC_CONTEXT_STALE` | 重读 `static-context`/`play-context`，重新展示后执行 |
| `TURN_CHANGED` | 回合已变；重读 `play-context --view turn`，不用旧 turn |
| `JOB_INDETERMINATE` | 已 dispatch 且不确定；先 `play-context`/`actor-read` 对账，不重放，`retry:false` |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑 |
| `ACTION_FORBIDDEN` | 非 GM 写操作；换 GM 或只读 |
| `INPUT_INVALID` | 修正 actionRef、目标、`--yes`、`--script-file` 或 JSON |
