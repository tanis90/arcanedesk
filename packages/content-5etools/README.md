# @arcanedesk/content-5etools

Zero-config 5e.tools class (Lv 1–20), subclass, feature, and spell search, resolution, Foundry v13 / dnd5e 5.3.x compiler, and LevelDB Module `.zip` archive builder for Arcane Desk.

## Features

- Bilingual Chinese (`5e.kiwee.top`) and English (`5etools-mirror-3` via jsDelivr / GitHub) resolution with automatic fallback and 7-day disk cache.
- Complete Lv 1–20 `Advancement` trees (`HitPoints`, primary & multiclass `Trait`, `Subclass`, `ItemGrant`, `AbilityScoreImprovement`, `ScaleValue`), companion class spell lists, and subclass always-prepared `additionalSpells`.
- Seamless `featureOverrides` and `spellOverrides` merging preserving exact 16-character alphanumeric `[0-9a-zA-Z]{16}` document & effect ID closure.
- Offline Foundry v13 LevelDB module `.zip` builder (`!items!` + `!items.effects!` split records) compatible with `mt-foundry-compat`'s `importModuleZip` and Actor Studio.
