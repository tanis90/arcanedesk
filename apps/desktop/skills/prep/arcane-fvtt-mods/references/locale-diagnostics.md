# 汉化模组与 Babele 本地化排障附录（Locale Diagnostics）

当用户反映“装了汉化包但界面/合集包还是英文”“切换中文后看不到翻译”或本地化后车卡器子职关联失效时，按本附录做只读诊断与无损修复。

## 1. `lang: "cn"` 与 `"zh-CN"` 语言代码错位

社区汉化模块存在两套常见 `lang` 代码声明：
- 旧版/社区惯例：`module.json` 的 `languages[].lang` 写 `"cn"`（例如部分老版 `cn` 核心汉化与 Babele 词典包）；
- 标准 BCP-47：`languages[].lang` 写 `"zh-CN"`（新版系统包与部分镜像包）。

**排障要点**：
1. 读取 `<数据目录>/Data/modules/<汉化包>/module.json` 的 `languages` 数组，核对每个条目的 `lang` 与 `path` 文件是否真实存在。
2. 在已登录的 GM 游戏页只读检查当前激活语言代码：`game.i18n.lang` 与 `game.settings.get("core", "language")`。
3. 若当前世界语言选了 `"zh-CN"` 而词典模块只注册了 `"cn"`（或反之），优先引导/协助将世界的 `core.language` 切换到主汉化包声明的 `lang` 代码，**不要擅自篡改受管镜像模块目录里的 `module.json`**（否则下次 `catalog` 对账会判本地篡改）。

## 2. Babele 合集翻译未生效快速自检

合集条目仍显示纯英文时，在 ready 游戏页执行一次只读自检：

```js
return {
  i18nLang: game.i18n?.lang,
  babeleActive: Boolean(game.modules?.get("babele")?.active),
  babeleInitialized: Boolean(game.babele?.initialized),
  registeredModules: (game.babele?.modules ?? []).map(m => ({ module: m.module, lang: m.lang, dir: m.dir })),
  translatedPacks: Array.from(game.packs ?? [])
    .filter(p => p.translated || game.babele?.isTranslated?.(p.collection))
    .map(p => p.collection),
};
```

- `babeleActive: false`：汉化词典依赖 `babele` 模块但尚未在世界 `moduleConfiguration` 中启用 `babele`。
- `babeleActive: true` 但 `registeredModules` 为空或 `lang` 与 `i18nLang` 不一致：语言代码错位（见 §1）或词典包未启用。

## 3. 双语/汉化内容创作的 `identifier` 保真铁律

无论是翻译既有条目还是创作中文职业/子职/种族/背景：
- **`name` 可以写中文或中英双语**（如 `"符文剑士 Rune Blade"`）；
- **`system.identifier` 与 `system.classIdentifier` 必须保持干净的小写英文 ASCII slug**（如 `classIdentifier: "fighter"`、`identifier: "starforged-knight"`）。绝不要把系统职业的 `identifier` 翻译成中文（如 `"战士"`），否则 dnd5e 的 `Advancement`、车卡器子职归属与 `spellList` 匹配会全部断链。
