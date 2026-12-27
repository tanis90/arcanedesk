/**
 * Concise JSON schema examples appended to `<command> --help` (via Commander
 * `.addHelpText("after", ...)`). Kept in one deterministic table so the help
 * text stays compact and PowerShell-safe (`--json-file payload.json`).
 */
export const COMMAND_SCHEMA_HELP: Record<string, string[]> = {
  "content-search": [
    "--json shape (alias accepted: \"type\" -> \"documentType\"; scope \"all\" fans out world+compendium):",
    "  { \"query\": \"哥布林\", \"documentType\": \"Actor\", \"scope\": \"compendium\", \"limit\": 10 }",
    "  scope: \"world\" (Actor|Scene) | \"compendium\" (Actor|Item) | \"all\" (default)",
    "  optional: packIds[] (compendium-only), actorType, itemType, cursor",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"query\": \"哥布林\", \"documentType\": \"Actor\", \"scope\": \"all\", \"limit\": 10 }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "compendium-browse": [
    "--json shapes (scope defaults to \"compendium\"):",
    "  { \"scope\": \"compendium\", \"type\": \"class\" | \"subclass\" | \"race\" | \"spell\" | \"item\", \"names\": [\"火球术\", \"法师护甲\"] }",
    "  { \"scope\": \"compendium\", \"type\": \"spell\", \"classUuid\": \"Compendium.dnd5e.classes.Item.xxx\", \"maxLevel\": 3, \"query\": \"火\" }",
    "  { \"scope\": \"compendium\", \"uuids\": [\"Compendium.dnd5e.spells.Item.xxx\"] }",
    "  catalog types class|subclass|race accept optional rules (\"2014\"|\"2024\"), page, pageSize (1..50)",
    "  spell/item accept query OR names, optional classUuid, maxLevel, itemType, page, pageSize",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"scope\": \"compendium\", \"type\": \"spell\", \"classUuid\": \"Compendium.dnd5e.classes.Item.xxx\", \"maxLevel\": 3, \"query\": \"火\" }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "advancement-plan": [
    "--json shape (only actorUuid, classUuid, characterLevel are required):",
    "  { \"actorUuid\": \"Actor.abc\", \"classUuid\": \"Compendium.dnd5e.classes.Item.xxx\",",
    "    \"raceUuid\": \"Compendium.dnd5e.races.Item.xxx\", \"subclassUuid\": \"Compendium.dnd5e.subclasses.Item.xxx\", \"characterLevel\": 5 }",
    "  returns steps, choices[].candidates, spellBudget and actorAdvanceArgs (pass to actor-advance --json)",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"actorUuid\": \"Actor.abc\", \"classUuid\": \"Compendium.dnd5e.classes.Item.xxx\", \"raceUuid\": \"Compendium.dnd5e.races.Item.xxx\", \"characterLevel\": 5 }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "actor-create": [
    "--json shapes (blank Actor accepts dnd5e.abilities ONLY; set hp/ac/movement via actor-edit or page-eval):",
    "  { \"name\": \"教堂守卫\", \"source\": { \"kind\": \"blank\", \"actorType\": \"npc\" | \"character\" }, \"dnd5e\": { \"abilities\": { \"str\": 10, \"dex\": 14, \"con\": 12, \"int\": 16, \"wis\": 12, \"cha\": 10 } } }",
    "  { \"name\": \"熊地精\", \"source\": { \"kind\": \"compendium\", \"packId\": \"dnd5e.monsters\", \"entryId\": \"<entryId>\" } }",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"name\": \"教堂守卫\", \"source\": { \"kind\": \"blank\", \"actorType\": \"npc\" } }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "actor-read": [
    "--json shape (or flags --actor-uuid / --include / --limit / --cursor):",
    "  { \"actorUuid\": \"Actor.abc\", \"include\": [\"items\", \"resources\", \"prototypeToken\", \"sceneTokens\"], \"limit\": 30, \"cursor\": null }",
    "  stdout data.readRef (in-page cache, no disk file) can be passed to writes as --read-ref <ref>",
    "  or write the full readState with --state-out <file> and pass --read-state <file> to writes",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"actorUuid\": \"Actor.abc\", \"include\": [\"items\", \"prototypeToken\"], \"limit\": 30 }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "actor-edit": [
    "--json shape (wrap field changes under changes):",
    "  { \"changes\": { \"name\": \"新名字\", \"dnd5e\": { \"hp\": { \"value\": 32, \"max\": 32 }, \"ac\": { \"flat\": 16 },",
    "      \"abilities\": { \"str\": 10, \"dex\": 14, \"con\": 12, \"int\": 16, \"wis\": 12, \"cha\": 10 } },",
    "      \"prototypeToken\": { \"name\": \"新名字\" }, \"image\": { \"sourcePath\": \"assets/portrait.png\" } } }",
    "  readState hand-off: --read-ref <ref from actor-read> | --read-state <file> | omit both to reuse this page's latest actor-read",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"changes\": { \"name\": \"新名字\", \"dnd5e\": { \"hp\": { \"value\": 32, \"max\": 32 } } } }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "actor-grant-items": [
    "--json shape:",
    "  { \"items\": [ { \"uuid\": \"Compendium.dnd5e.items.Item.xxx\", \"quantity\": 1 } ] }",
    "  readState hand-off: --read-ref <ref from actor-read> | --read-state <file> | omit both to reuse this page's latest actor-read",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"items\": [ { \"uuid\": \"Compendium.dnd5e.items.Item.xxx\", \"quantity\": 1 } ] }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "actor-advance": [
    "--json shape (start from advancement-plan's actorAdvanceArgs, then fill choices):",
    "  { ...actorAdvanceArgsFromPlan, \"choices\": { \"bySlot\": { \"<slotKey>\": { \"choose\": \"<candidateId>\" } } },",
    "    \"additionalItems\": [ { \"uuid\": \"Compendium.dnd5e.spells.Item.xxx\" } ], \"fullSpellList\": true }",
    "  readState hand-off: --read-ref <ref from actor-read> | --read-state <file> | omit both to reuse this page's latest actor-read",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"actorUuid\": \"Actor.abc\", \"classUuid\": \"Compendium.dnd5e.classes.Item.xxx\", \"characterLevel\": 2, \"choices\": { \"bySlot\": {} } }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "scene-read": [
    "--json shape (or flags --scene-uuid / --include / --limit / --cursor):",
    "  { \"sceneUuid\": \"Scene.abc\", \"include\": [\"tokens\", \"walls\", \"lights\", \"tiles\", \"notes\", \"sounds\"], \"limit\": 50 }",
    "  stdout data.readRef (in-page cache, no disk file) can be passed to writes as --read-ref <ref>",
    "  or write the full readState with --state-out <file> and pass --read-state <file> to writes",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"sceneUuid\": \"Scene.abc\", \"include\": [\"tokens\"] }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "scene-apply": [
    "--json shapes (scene accepts name, active, background, width, height, grid — omit padding):",
    "  { \"operation\": \"create\", \"scene\": { \"name\": \"Cave\", \"width\": 1400, \"height\": 1000,",
    "      \"grid\": { \"size\": 100, \"distance\": 5, \"units\": \"ft\" }, \"background\": { \"dataPath\": \"arcanedesk/assets/map.png\" },",
    "      \"active\": false }, \"tokens\": { \"create\": [ { \"actorUuid\": \"Actor.abc\", \"x\": 900, \"y\": 450, \"hidden\": false } ] } }",
    "  { \"operation\": \"update\", \"sceneUuid\": \"Scene.abc\", \"scene\": { \"name\": \"New\" },",
    "      \"tokens\": { \"update\": [ { \"tokenId\": \"<id>\", \"changes\": { \"hidden\": true } } ], \"deleteIds\": [ \"<id>\" ] } }",
    "  update hand-off: --read-ref <ref from scene-read> | --read-state <file> | omit both to reuse this page's latest scene-read",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"operation\": \"create\", \"scene\": { \"name\": \"Cave\", \"width\": 1400, \"height\": 1000, \"active\": false } }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "conditions-set": [
    "--json shape:",
    "  { \"targets\": [ { \"kind\": \"actor\", \"actorUuid\": \"Actor.abc\" }, { \"kind\": \"token\", \"tokenUuid\": \"Scene.s1.Token.t1\" } ],",
    "    \"conditions\": [ { \"key\": \"prone\", \"active\": true } ] }",
    "  (shorthand also accepted: targets[].uuid and conditions: { \"add\": [\"prone\"], \"remove\": [] }); --mode prep | combat",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"targets\": [ { \"kind\": \"actor\", \"actorUuid\": \"Actor.abc\" } ], \"conditions\": [ { \"key\": \"prone\", \"active\": true } ] }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "image-apply": [
    "--json shape:",
    "  { \"sourcePath\": \"assets/map.png\", \"targetUuid\": \"Actor.abc\", \"syncPlacedTokens\": true }",
    "  targetUuid accepts Actor.<id> | Item.<id> | JournalEntry.<id>.JournalEntryPage.<id> (omit to upload only)",
    "  alternative: { \"dataPath\": \"arcanedesk/assets/map.png\" } (already-uploaded Data path, no upload)",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"sourcePath\": \"assets/map.png\", \"targetUuid\": \"Actor.abc\", \"syncPlacedTokens\": true }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "scene-import": [
    "--json shapes (mtcompat):",
    "  { \"operation\": \"create\", \"sourcePath\": \"assets/map.png\", \"name\": \"Cave\", \"grid\": { \"size\": 100, \"distance\": 5, \"units\": \"ft\" } }",
    "  { \"operation\": \"create\", \"sourcePath\": \"assets/scene.json\", \"backgroundSourcePath\": \"assets/map.png\" }",
    "  { \"operation\": \"update\", \"sourcePath\": \"assets/scene.json\", \"sceneUuid\": \"Scene.abc\" }",
    "  update hand-off: --read-ref <ref from scene-read> | --read-state <file> | omit both to reuse this page's latest scene-read",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"operation\": \"create\", \"sourcePath\": \"assets/map.png\", \"name\": \"Cave\" }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "page-eval": [
    "script is a JS async function body (top-level await allowed; use return for the value):",
    "  return { ready: game.ready, world: game.world.id };",
    "  pass the script with --script-file probe.js (PowerShell-safe) or --script @probe.js / --script @-",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 'return { ready: game.ready, world: game.world.id };'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "builder-source-attach": [
    "--json shape:",
    "  { \"sourceUuids\": [\"Item.abc\", \"Item.def\"], \"title\": \"铸星武士\", \"moduleId\": \"homebrew-starforged\", \"version\": \"1.0.0\" }",
    "  sourceUuids: 1..20 world Item.<id> UUIDs (transitively attached world Item refs are pulled in)",
    "  add --dry-run to preview without writing; a real write requires --yes (and rejects --no-gm)",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"sourceUuids\": [\"Item.abc\"], \"title\": \"铸星武士\", \"moduleId\": \"homebrew-starforged\" }'",
    "    arcanedesk-cli <command> --json-file payload.json [--yes]"
  ],
  "monster-search": [
    "Offline 5e.tools monster index search (no CDP connection required):",
    "  arcanedesk-cli monster-search --query \"噬脑怪\" [--source MM] [--limit 10] [--out results.json]",
    "  --json / --json-file shape: { \"query\": \"噬脑怪\", \"source\": \"MM\", \"limit\": 10 }",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"query\": \"噬脑怪\", \"source\": \"MM\", \"limit\": 5 }'",
    "    arcanedesk-cli monster-search --json-file payload.json"
  ],
  "monster-import": [
    "Fetch from 5e.tools (auto-fallback Chinese -> English), convert to dnd5e 5.x Actor + Activities, and import (requires --yes; rejects --no-gm):",
    "  arcanedesk-cli monster-import --id \"intellect-devourer:mm\" --yes [--target-folder \"怪物\"]",
    "  arcanedesk-cli monster-import --name \"噬脑怪\" --source MM --yes",
    "  --json / --json-file shape: { \"id\": \"intellect-devourer:mm\", \"name\": \"噬脑怪\", \"source\": \"MM\", \"targetFolder\": \"怪物\", \"overrides\": { \"hp\": 30 } }",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"id\": \"intellect-devourer:mm\", \"targetFolder\": \"怪物\" }'",
    "    arcanedesk-cli monster-import --json-file payload.json --yes"
  ],
  "content-5e-fetch": [
    "Offline/direct 5e.tools search & blueprint fetch (no CDP connection required):",
    "  arcanedesk-cli content-5e-fetch --action search --kind class --query \"战士\" --ruleset 2024",
    "  arcanedesk-cli content-5e-fetch --action spell --name \"火球术\" --ruleset 2024",
    "  arcanedesk-cli content-5e-fetch --action class --class-name \"Fighter\" --subclass \"Battle Master\" --max-level 20",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"action\": \"class\", \"className\": \"Fighter\", \"subclassNames\": [\"Battle Master\"], \"ruleset\": \"2024\", \"maxLevel\": 20 }'",
    "    arcanedesk-cli content-5e-fetch --json-file payload.json"
  ],
  "dsl-compile": [
    "Offline batch Automation DSL validator & compiler (1..30 items, no CDP connection required):",
    "  arcanedesk-cli dsl-compile --identifier \"second-wind\" --kind feat --dsl-file second-wind.yaml [--include-reference]",
    "  --json / --json-file shape: { \"items\": [ { \"identifier\": \"second-wind\", \"kind\": \"feat\", \"dslSource\": \"...\" } ], \"includeReference\": false }",
    "  PowerShell-safe payload file:",
    "    Set-Content payload.json -Encoding utf8 '{ \"items\": [ { \"identifier\": \"second-wind\", \"kind\": \"feat\", \"dslSource\": \"kind: feat\" } ] }'",
    "    arcanedesk-cli dsl-compile --json-file payload.json"
  ],
  "pack-build": [
    "Build a Foundry v13 LevelDB Module .zip (default targetMode: \"module_zip\", offline) or upsert live world Items (\"world_items\", requires --yes):",
    "  --json / --json-file shape:",
    "  { \"targetMode\": \"module_zip\", \"moduleId\": \"arcane-fighter-2024\", \"title\": \"战士1-20级自动化合集\", \"ruleset\": \"2024\",",
    "    \"classes\": [ { \"className\": \"Fighter\", \"subclassNames\": [\"Battle Master\"], \"maxLevel\": 20 } ],",
    "    \"spells\": [ { \"name\": \"Shield\" } ], \"dslOverrides\": [ { \"identifier\": \"second-wind\", \"dslSource\": \"...\" } ] }",
    "  PowerShell-safe payload file:",
    "    arcanedesk-cli pack-build --json-file pack.json",
    "    arcanedesk-cli pack-build --target-mode world_items --json-file pack.json --yes"
  ],
  "mods-list": [
    "Inspect Foundry Data/systems and Data/modules (offline filesystem scan; no CDP required):",
    "  arcanedesk-cli mods-list --data-path \"C:\\Users\\you\\AppData\\Local\\FoundryVTT\"",
    "  accepts a Foundry root directory (with Config/options.json or Data/) or a direct Data/ directory"
  ],
  "mods-install": [
    "Repair nested module directories or install a Foundry module (requires --yes; choose exactly one mode):",
    "  arcanedesk-cli mods-install --data-path \"<foundry-root-or-Data>\" --repair-nested [dirName] --yes",
    "  arcanedesk-cli mods-install --data-path \"<foundry-root-or-Data>\" --zip \"./mod.zip\" --yes",
    "  arcanedesk-cli mods-install --data-path \"<foundry-root-or-Data>\" --manifest-url \"https://.../module.json\" --yes",
    "  arcanedesk-cli mods-install --data-path \"<foundry-root-or-Data>\" --module-id \"dnd5e-animations\" --yes"
  ]
};
