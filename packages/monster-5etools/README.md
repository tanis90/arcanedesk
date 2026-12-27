# @arcanedesk/monster-5etools

Zero-config 5e.tools monster search, upstream source resolution (with Chinese mirror primary + English CDN/GitHub fallback and `_copy` inheritance), and clean-room Foundry VTT v13 / dnd5e 5.x (`Activities`) converter for Arcane Desk.

## Exports

- `searchMonsters({ query, source?, limit? })`: Local metadata-only search (`data/monster-index.json`, ~2,600 monsters, no rules text).
- `resolveMonsterSource({ id?, name?, source? }, options?)`: Fetches raw monster data with automatic mirror fallback, disk caching, `_copy` resolution, and tag integrity checks.
- `convertMonsterToDnd5e(record, options?)`: Converts a 5e.tools monster record into Foundry v13 + dnd5e 5.x `actorData` and `itemsData`.
- `importMonsterPayload(input, options?)`: End-to-end source resolution + conversion bundle ready for Foundry import.
- `buildFoundryImportScript()`: Self-contained browser-side `async function (payloadJson)` compatible with both Foundry VTT (`/game`) and `mtcompat` (`play.html`).
