#!/usr/bin/env node

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = resolve(__dirname, "../data/content-index.json");

const PRIMARY_ORIGIN = "https://5e.kiwee.top";
const EN_MIRROR_ORIGINS = [
  "https://raw.githubusercontent.com/5etools-mirror-3/5etools-src/main",
  "https://cdn.jsdelivr.net/gh/5etools-mirror-3/5etools-src@main",
];

const EXCLUDED_SOURCES = new Set(["WOW"]);
const RULESET_2024_SOURCES = new Set(["XPHB", "XDMG", "XMM", "EFA", "FRHOF", "FRAIF", "RHW", "AU"]);

const CANONICAL_CLASS_ALIASES = new Map([
  ["barbarian", "barbarian"],
  ["野蛮人", "barbarian"],
  ["bard", "bard"],
  ["吟游诗人", "bard"],
  ["cleric", "cleric"],
  ["牧师", "cleric"],
  ["druid", "druid"],
  ["德鲁伊", "druid"],
  ["fighter", "fighter"],
  ["战士", "fighter"],
  ["monk", "monk"],
  ["武僧", "monk"],
  ["paladin", "paladin"],
  ["圣武士", "paladin"],
  ["圣骑士", "paladin"],
  ["ranger", "ranger"],
  ["游侠", "ranger"],
  ["rogue", "rogue"],
  ["游荡者", "rogue"],
  ["盗贼", "rogue"],
  ["sorcerer", "sorcerer"],
  ["术士", "sorcerer"],
  ["warlock", "warlock"],
  ["魔契师", "warlock"],
  ["邪术师", "warlock"],
  ["契术师", "warlock"],
  ["wizard", "wizard"],
  ["法师", "wizard"],
  ["artificer", "artificer"],
  ["奇械师", "artificer"],
]);

const CANONICAL_CLASS_IDS = new Set(CANONICAL_CLASS_ALIASES.values());

function toSlugIdentifier(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "item";
  const canonical = CANONICAL_CLASS_ALIASES.get(trimmed) ?? CANONICAL_CLASS_ALIASES.get(trimmed.toLowerCase());
  if (canonical) return canonical;

  return trimmed
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’`]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

function hasCjk(value) {
  return /[\u3400-\u9fff]/.test(String(value ?? ""));
}

function isExcludedSource(src) {
  const upper = String(src ?? "").trim().toUpperCase();
  if (!upper) return false;
  if (EXCLUDED_SOURCES.has(upper)) return true;
  if (upper.startsWith("UA")) return true;
  return false;
}

function inferRuleset(record) {
  const edition = String(record?.edition ?? "").trim().toLowerCase();
  if (edition === "one") return "2024";
  if (edition === "classic") return "2014";
  if (record?.srd52 === true || record?.basicRules2024 === true) return "2024";
  const src = String(record?.source ?? "").trim().toUpperCase();
  if (RULESET_2024_SOURCES.has(src)) return "2024";
  return "2014";
}

function resolveClassId(nameOrRecord) {
  if (!nameOrRecord) return "";
  if (typeof nameOrRecord === "string") {
    const trimmed = nameOrRecord.trim();
    return (
      CANONICAL_CLASS_ALIASES.get(trimmed) ??
      CANONICAL_CLASS_ALIASES.get(trimmed.toLowerCase()) ??
      toSlugIdentifier(trimmed)
    );
  }
  const en = String(nameOrRecord.ENG_name ?? "").trim();
  const raw = String(nameOrRecord.name ?? "").trim();
  const hit =
    CANONICAL_CLASS_ALIASES.get(en.toLowerCase()) ??
    CANONICAL_CLASS_ALIASES.get(raw) ??
    CANONICAL_CLASS_ALIASES.get(raw.toLowerCase());
  if (hit) return hit;
  return toSlugIdentifier(en || raw);
}

function lookupCaseInsensitive(map, key) {
  if (!map || !key) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function resolveSubclassCopy(sub, allSubclasses, depth = 0) {
  if (!sub?._copy || depth > 5) return sub;
  const copySpec = sub._copy;
  const parent = allSubclasses.find((candidate) => {
    if (candidate === sub) return false;
    const sameSource = String(candidate.source ?? "").toUpperCase() === String(copySpec.source ?? "").toUpperCase();
    const sameClassSource =
      String(candidate.classSource ?? "PHB").toUpperCase() === String(copySpec.classSource ?? "PHB").toUpperCase();
    const sameShort =
      String(candidate.shortName ?? "") === String(copySpec.shortName ?? "") ||
      (copySpec.ENG_name && String(candidate.ENG_name ?? "") === String(copySpec.ENG_name));
    const sameName =
      String(candidate.name ?? "") === String(copySpec.name ?? "") ||
      (copySpec.ENG_name && String(candidate.ENG_name ?? "") === String(copySpec.ENG_name));
    return sameSource && sameClassSource && (sameShort || sameName);
  });
  if (!parent) return sub;
  const resolvedParent = resolveSubclassCopy(parent, allSubclasses, depth + 1);
  const merged = JSON.parse(JSON.stringify(resolvedParent));
  for (const [k, v] of Object.entries(sub)) {
    if (k === "_copy") continue;
    merged[k] = JSON.parse(JSON.stringify(v));
  }
  delete merged._copy;
  return merged;
}

function resolveSpellClasses(rawSpell, sourcesJson) {
  const classes = new Set();

  const inlineClasses = rawSpell.classes?.fromClassList ?? rawSpell.classes?.fromClassListVariant;
  if (Array.isArray(inlineClasses)) {
    for (const c of inlineClasses) {
      if (isExcludedSource(c?.source) || isExcludedSource(c?.definedInSource)) continue;
      const id = resolveClassId(c);
      if (id && CANONICAL_CLASS_IDS.has(id)) classes.add(id);
    }
  }

  if (sourcesJson) {
    const spellSource = String(rawSpell.source ?? "PHB").trim();
    const sourceBucket = lookupCaseInsensitive(sourcesJson, spellSource);
    if (sourceBucket) {
      const rawName = String(rawSpell.name ?? "").trim();
      const enName = String(rawSpell.ENG_name ?? "").trim();
      const entry =
        (rawName ? lookupCaseInsensitive(sourceBucket, rawName) : undefined) ??
        (enName ? lookupCaseInsensitive(sourceBucket, enName) : undefined);
      if (entry) {
        const list = [...(entry.class ?? []), ...(entry.classVariant ?? [])];
        for (const c of list) {
          if (isExcludedSource(c?.source) || isExcludedSource(c?.definedInSource)) continue;
          const id = resolveClassId(c);
          if (id && CANONICAL_CLASS_IDS.has(id)) classes.add(id);
        }
      }
    }
  }

  return [...classes].sort();
}

async function fetchJson(url, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": "arcanedesk-content-index-builder/0.1" },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchEnglishClassFile(fileName) {
  for (const enOrigin of EN_MIRROR_ORIGINS) {
    try {
      return await fetchJson(`${enOrigin}/data/class/${fileName}`, 15000);
    } catch {
      // try next mirror
    }
  }
  return null;
}

async function main() {
  const classIndex = await fetchJson(`${PRIMARY_ORIGIN}/data/class/index.json`);
  const spellIndex = await fetchJson(`${PRIMARY_ORIGIN}/data/spells/index.json`);
  const spellSources = await fetchJson(`${PRIMARY_ORIGIN}/data/spells/sources.json`).catch(() => null);

  const seenIds = new Set();
  const classEntries = [];
  const subclassEntries = [];
  const spellEntries = [];
  const loadedClassFiles = [];
  const loadedSpellBooks = [];

  function registerUniqueId(baseId) {
    if (!seenIds.has(baseId)) {
      seenIds.add(baseId);
      return baseId;
    }
    let suffix = 2;
    while (seenIds.has(`${baseId}-${suffix}`)) {
      suffix++;
    }
    const next = `${baseId}-${suffix}`;
    seenIds.add(next);
    return next;
  }

  // 1. Classes & Subclasses
  for (const [classKey, fileName] of Object.entries(classIndex)) {
    const data = await fetchJson(`${PRIMARY_ORIGIN}/data/class/${fileName}`);
    const rawClasses = Array.isArray(data?.class) ? data.class : [];
    const rawSubclasses = Array.isArray(data?.subclass) ? data.subclass : [];

    // Check if file has any official non-sidekick classes or subclasses
    const officialClasses = rawClasses.filter(
      (c) => !c?.isSidekick && !isExcludedSource(c?.source),
    );
    if (officialClasses.length === 0) {
      continue;
    }

    // Fetch English companion class file to enrich authentic English shortName (enShort) for subclasses
    const enClassData = await fetchEnglishClassFile(fileName);
    const enSubShortLookup = new Map();
    for (const enSub of enClassData?.subclass ?? []) {
      const enName = String(enSub.name ?? "").trim();
      const enShort = String(enSub.shortName ?? "").trim();
      const src = String(enSub.source ?? "").trim().toLowerCase();
      const cSrc = String(enSub.classSource ?? "phb").trim().toLowerCase();
      if (enName && enShort) {
        enSubShortLookup.set(`${enName.toLowerCase()}|${src}|${cSrc}`, enShort);
        if (!enSubShortLookup.has(`${enName.toLowerCase()}|${src}`)) {
          enSubShortLookup.set(`${enName.toLowerCase()}|${src}`, enShort);
        }
      }
    }

    let clsCount = 0;
    let subCount = 0;

    for (const cls of officialClasses) {
      const s = String(cls.source ?? "PHB").trim();
      const en = String(cls.ENG_name ?? cls.name ?? "").trim();
      const rawName = String(cls.name ?? en).trim();
      const zh = hasCjk(rawName) ? rawName : "";
      const identifier = resolveClassId(cls);
      const r = inferRuleset(cls);
      if (!en || !identifier) continue;

      const baseId = `${identifier}:${s.toLowerCase()}`;
      if (seenIds.has(baseId)) continue;
      seenIds.add(baseId);

      classEntries.push({
        id: baseId,
        kind: "class",
        identifier,
        en,
        zh,
        s,
        r,
      });
      clsCount++;
    }

    for (const rawSub of rawSubclasses) {
      const rawSrc = String(rawSub.source ?? "PHB").trim();
      const rawClassSrc = String(rawSub.classSource ?? "PHB").trim();
      if (isExcludedSource(rawSrc) || isExcludedSource(rawClassSrc)) continue;

      // Skip synthetic 2014 -> 2024 backwards-compatibility _copy bridge entries
      const isBridgeCopy =
        Boolean(rawSub._copy) &&
        RULESET_2024_SOURCES.has(rawClassSrc.toUpperCase()) &&
        !RULESET_2024_SOURCES.has(rawSrc.toUpperCase()) &&
        rawSub.edition !== "one";
      if (isBridgeCopy) continue;

      const sub = resolveSubclassCopy(rawSub, rawSubclasses);
      const s = String(sub.source ?? rawSrc).trim();
      const cs = String(sub.classSource ?? rawClassSrc).trim();
      if (isExcludedSource(s) || isExcludedSource(cs)) continue;

      const clsId = resolveClassId(String(sub.className ?? classKey));
      if (!CANONICAL_CLASS_IDS.has(clsId)) continue;

      const en = String(sub.ENG_name ?? sub.ENG_shortName ?? sub.name ?? "").trim();
      const rawName = String(sub.name ?? en).trim();
      const zh = hasCjk(rawName) ? rawName : "";
      const rawShort = String(sub.shortName ?? "").trim();
      const zhShort = hasCjk(rawShort) && rawShort !== zh ? rawShort : "";

      const enShortCandidate =
        String(sub.ENG_shortName ?? "").trim() ||
        enSubShortLookup.get(`${en.toLowerCase()}|${s.toLowerCase()}|${cs.toLowerCase()}`) ||
        enSubShortLookup.get(`${en.toLowerCase()}|${s.toLowerCase()}`) ||
        (!hasCjk(rawShort) ? rawShort : "");
      const enShort = enShortCandidate && enShortCandidate !== en ? enShortCandidate : "";

      const subId = toSlugIdentifier(en || rawName);
      if (!en || !subId) continue;

      const r =
        RULESET_2024_SOURCES.has(cs.toUpperCase()) || inferRuleset(sub) === "2024"
          ? "2024"
          : "2014";

      const baseId = `${clsId}:${subId}:${s.toLowerCase()}`;
      if (seenIds.has(baseId)) continue;
      seenIds.add(baseId);

      const entry = {
        id: baseId,
        kind: "subclass",
        identifier: subId,
        cls: clsId,
        en,
        ...(enShort ? { enShort } : {}),
        zh,
        ...(zhShort ? { zhShort } : {}),
        s,
        cs,
        r,
      };
      subclassEntries.push(entry);
      subCount++;
    }

    loadedClassFiles.push(`${classKey}(${clsCount}c/${subCount}s)`);
  }

  // 2. Spells
  for (const [srcKey, fileName] of Object.entries(spellIndex)) {
    if (isExcludedSource(srcKey)) continue;
    const data = await fetchJson(`${PRIMARY_ORIGIN}/data/spells/${fileName}`);
    const spells = Array.isArray(data?.spell) ? data.spell : [];
    let count = 0;

    for (const sp of spells) {
      const s = String(sp.source ?? srcKey).trim();
      if (isExcludedSource(s)) continue;

      const en = String(sp.ENG_name ?? sp.name ?? "").trim();
      const rawName = String(sp.name ?? en).trim();
      const zh = hasCjk(rawName) ? rawName : "";
      const identifier = toSlugIdentifier(en || rawName);
      if (!en || !identifier) continue;

      const r = inferRuleset(sp);
      const lv = Math.max(0, Math.min(9, Number(sp.level ?? 0)));
      const sch = String(sp.school ?? "V").trim();
      const cls = resolveSpellClasses(sp, spellSources);

      const id = registerUniqueId(`${identifier}:${s.toLowerCase()}`);
      const entry = {
        id,
        kind: "spell",
        identifier,
        en,
        zh,
        s,
        r,
        lv,
        sch,
      };
      if (cls.length > 0) {
        entry.cls = cls;
      }
      spellEntries.push(entry);
      count++;
    }

    if (count > 0) {
      loadedSpellBooks.push(`${srcKey}(${count})`);
    }
  }

  classEntries.sort((a, b) => a.identifier.localeCompare(b.identifier) || a.s.localeCompare(b.s));
  subclassEntries.sort(
    (a, b) =>
      a.cls.localeCompare(b.cls) ||
      a.identifier.localeCompare(b.identifier) ||
      a.s.localeCompare(b.s),
  );
  spellEntries.sort((a, b) => a.identifier.localeCompare(b.identifier) || a.s.localeCompare(b.s));

  const allEntries = [...classEntries, ...subclassEntries, ...spellEntries];
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  const payload = JSON.stringify(allEntries);
  writeFileSync(OUTPUT_PATH, payload, "utf8");

  console.log(`Origin: ${PRIMARY_ORIGIN}`);
  console.log(`Loaded class files (${loadedClassFiles.length}): ${loadedClassFiles.join(", ")}`);
  console.log(`Loaded spell books (${loadedSpellBooks.length}): ${loadedSpellBooks.join(", ")}`);
  console.log(
    `Counts: classes=${classEntries.length}, subclasses=${subclassEntries.length}, spells=${spellEntries.length}, total=${allEntries.length}`,
  );
  console.log(`Wrote ${payload.length} bytes (${(payload.length / 1024).toFixed(1)} KB) to ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
