## 领域速查

- 只读：`static-context`、`play-context --view turn`、`battle-context`、`turn-context`；执行：`execute-action`、`execute-turn`、`conditions-set --mode combat`。
- 固定顺序 `static-context → play-context --view turn → execute-action`；每次执行前必读 turn。
- 临时开战：`page-eval --script-file` 启动 Combat（`CONFIG.Combat.documentClass.create({ scene, active: true })` + `createEmbeddedDocuments("Combatant", ...)` + `rollAll()`/`startCombat()`）；**绝不调用 `combat.activate()`**。
