# 战术网格坐标、墙体空位速查与 2024 遭遇 XP 预算

供 `arcane-scene-encounter` 在复杂房间落怪、检查 `padding` 偏移或为 DM 估算遭遇强度时按需参考。

## 1. `sceneRect` 内框坐标纪律（防 `padding` 落出地图灰边）

Foundry 场景默认带 `padding: 0.25`（四周围一圈 25% 灰边），此时画布内部坐标系里的真实地图左上角**不是 `(0, 0)`**，而是 `scene.dimensions.sceneRect` 的 `(x, y)`：

- **新建精确网格地图**（如已知 `1400×1000` 像素、`grid.size: 100`）：直接设 `padding: 0`（`scene_apply` 默认即无额外偏移），此时地图有效像素就是 `x ∈ [0, width)`、`y ∈ [0, height)`，第 `(col, row)` 格（0 起算）左上角为 `(col * gridSize, row * gridSize)`。
- **在既有带 `padding` 的场景上摆怪/放灯**：先读 `scene.dimensions`（或 `foundry_scene_get`），用 `rect = scene.dimensions.sceneRect` 换算——地图内相对坐标 `(relX, relY)` 对应的画布坐标为 `(rect.x + relX, rect.y + relY)`，绝不要把 Token 丢进 `x < rect.x` 的灰边区。
- **多只怪同点刷出防重叠**：在同一区域刷 N 只怪时，按 `gridSize` 错开相邻格子（如 `(x, y)`、`(x, y - grid)`、`(x + grid, y)`），不要把 3 个 Token 叠在完全相同的 `(x, y)` 像素上。

## 2. 复杂房间一次只读 ASCII 墙体/占用投影（免截图猜坐标）

在墙体密集的地城场景里一次摆对空地坐标，不需要反复摆完截图再挪。用下面一段**纯只读**脚本把目标区域的阻挡墙（`wall.move > 0` 且非开启门 `wall.ds !== 1`）和存量 Token 投影成紧凑字符网格（`.` 空地、`#` 墙体穿过、`T` 已有棋子），一次返回纯 JSON 选好落点：

```js
const scene = game.scenes.get("<sceneId>");
const d = scene.dimensions;
const gs = scene.grid.size || 100;
const rect = d?.sceneRect ?? { x: 0, y: 0, width: scene.width, height: scene.height };
const cols = Math.min(40, Math.ceil(rect.width / gs));
const rows = Math.min(30, Math.ceil(rect.height / gs));
const grid = Array.from({ length: rows }, () => Array(cols).fill("."));

for (const w of scene.walls) {
  if (!(w.move > 0) || w.ds === 1) continue;
  const [x1, y1, x2, y2] = w.c;
  const steps = Math.max(2, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / (gs * 0.25)));
  for (let i = 0; i <= steps; i++) {
    const px = x1 + ((x2 - x1) * i) / steps;
    const py = y1 + ((y2 - y1) * i) / steps;
    const c = Math.floor((px - rect.x) / gs);
    const r = Math.floor((py - rect.y) / gs);
    if (r >= 0 && r < rows && c >= 0 && c < cols) grid[r][c] = "#";
  }
}
for (const t of scene.tokens) {
  const c = Math.floor((t.x - rect.x) / gs);
  const r = Math.floor((t.y - rect.y) / gs);
  if (r >= 0 && r < rows && c >= 0 && c < cols) grid[r][c] = "T";
}
return {
  sceneRect: rect,
  gridSize: gs,
  cellToCanvasNote: "canvasX = sceneRect.x + col * gridSize; canvasY = sceneRect.y + row * gridSize",
  ascii: grid.map((row, r) => `${String(r).padStart(2, "0")}: ${row.join("")}`).join("\n"),
};
```

## 3. 世界存量怪物候选快速体检（跳过空壳 Actor）

复用世界已有怪物 Actor 摆遭遇前，确认该 Actor 不是 `hp.max === 0` 或没有任何动作/武器的空壳；发现世界里有同名空壳时改从合集（`compendium`）复制完整怪物：

```js
const candidates = game.actors
  .filter(a => a.type === "npc" && /哥布林|goblin/i.test(a.name))
  .map(a => ({
    uuid: a.uuid,
    name: a.name,
    hpMax: a.system?.attributes?.hp?.max ?? 0,
    ac: a.system?.attributes?.ac?.value ?? null,
    cr: a.system?.details?.cr ?? null,
    itemCount: a.items?.size ?? 0,
  }));
return { candidates };
```

## 4. D&D 2024 DMG 遭遇 XP 预算速查（无多怪乘数）

DM 要求“按队伍等级配一场适中/困难遭遇”时使用 2024 DMG 单角色 XP 预算表（**2024 规则取消了多怪物数量乘数**，直接累加怪物标准 XP 与全队总预算对比）：

| 角色等级 | 低难度 (Low) | 中等 (Moderate) | 高难度 (High) | 角色等级 | 低难度 (Low) | 中等 (Moderate) | 高难度 (High) |
|---:|---:|---:|---:|---:|---:|---:|---:|
| **1 级** | 50 | 75 | 100 | **6 级** | 600 | 1,000 | 1,400 |
| **2 级** | 100 | 150 | 200 | **7 级** | 750 | 1,300 | 1,700 |
| **3 级** | 150 | 225 | 400 | **8 级** | 1,000 | 1,700 | 2,100 |
| **4 级** | 250 | 375 | 500 | **9 级** | 1,300 | 2,000 | 2,600 |
| **5 级** | 500 | 750 | 1,100 | **10 级** | 1,600 | 2,300 | 3,100 |

常用低阶 CR 单怪 XP：CR `0` = 10、`1/8` = 25、`1/4` = 50、`1/2` = 100、`1` = 200、`2` = 450、`3` = 700、`4` = 1,100、`5` = 1,800。
