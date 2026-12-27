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
const HAZARD_ALLOWED_SOURCES = new Set(["PHB", "XPHB", "DMG", "XDMG", "XGE", "TCE"]);
const WEAPON_PROPERTY_ALLOWED_SOURCES = new Set(["PHB", "XPHB", "DMG", "XDMG"]);
const PHB_RULE_CHAPTERS = [5, 6, 7, 8, 9, 10];
const XPHB_RULE_CHAPTERS = [1, 2, 6, 7];

const SKIP_BOOK_SECTION_EN_EXACT = new Set([
  "Spell Descriptions",
  "Trade Goods",
  "Trinkets",
  "Player or DM?",
  "Being a Player",
  "Being the Dungeon Master",
  "An Ongoing Game",
  "Adventures",
  "Campaigns",
  "Social Interaction Examples",
  "Exploration Example",
  "Combat and Damage Example",
  "Get Ready",
  "Talk with Your DM",
  "Choose a Character Sheet",
  "Create Your Character",
  "Step 1: Choose a Class",
  "Step 2: Determine Origin",
  "Step 3: Determine Ability Scores",
  "Step 4: Choose an Alignment",
  "Step 5: Fill in Details",
  "Starting at Higher Levels",
]);

const SKIP_REPEATED_DEPTH3_EN = new Set([
  "Ability Modifier",
  "Proficiency Bonus",
  "Difficulty Class",
  "Armor Class",
  "Spellcasting Ability",
]);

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

async function fetchEnglishDataFile(relativePath, timeoutMs = 20000) {
  const cleanRel = relativePath.replace(/^\/+/, "");
  for (const enOrigin of EN_MIRROR_ORIGINS) {
    try {
      return await fetchJson(`${enOrigin}/${cleanRel}`, timeoutMs);
    } catch {
      // try next mirror
    }
  }
  return null;
}

async function fetchEnglishClassFile(fileName) {
  return fetchEnglishDataFile(`data/class/${fileName}`, 15000);
}

function collectBookNodesById(node, map = new Map()) {
  if (!node || typeof node !== "object") return map;
  if (Array.isArray(node)) {
    for (const item of node) collectBookNodesById(item, map);
    return map;
  }
  if (typeof node.id === "string" && typeof node.name === "string") {
    map.set(node.id, node);
  }
  for (const key of ["bookData", "data", "entries"]) {
    if (node[key]) collectBookNodesById(node[key], map);
  }
  return map;
}

function stripPriceSuffixEn(name) {
  return name.replace(/\s*\(\s*(?:[\d,]+(?:\s*(?:cp|sp|ep|gp|pp))|varies|[^)]*(?:cp|sp|ep|gp|pp))\s*\)\s*$/i, "").trim();
}

function stripPriceSuffixZh(name) {
  return name.replace(/\s*[（(][^）)]*(?:CP|SP|EP|GP|PP|多种|多类)[^）)]*[）)]\s*$/i, "").trim();
}

function extractRuleBookSections({ cnBook, enBook, file, source, ruleset, chapterIndices, registerUniqueId }) {
  const chapters = Array.isArray(cnBook?.data)
    ? cnBook.data
    : Array.isArray(cnBook?.bookData?.[0]?.data)
      ? cnBook.bookData[0].data
      : [];
  const enById = collectBookNodesById(enBook);
  const out = [];

  function walk(node, namedDepth, parentEn) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, namedDepth, parentEn);
      return;
    }

    const isRuleContainer = node.type === "section" || node.type === "entries" || node.type === "inset";
    const rawZhOrName = typeof node.name === "string" ? node.name.trim() : "";
    const hasEntries = Array.isArray(node.entries) && node.entries.length > 0;

    let nextDepth = namedDepth;
    let nextParentEn = parentEn;

    if (isRuleContainer && rawZhOrName && typeof node.id === "string" && node.id && hasEntries) {
      const enNode = enById.get(node.id);
      let en = String(node.ENG_name ?? enNode?.name ?? (!hasCjk(rawZhOrName) ? rawZhOrName : "")).trim();
      let zh = hasCjk(rawZhOrName) ? rawZhOrName : (node.ENG_name ? rawZhOrName : "");

      // Clean inline 5e.tools tags if any appear in a heading
      en = en.replace(/\{@[a-zA-Z0-9_]+\s+([^|}]+)(?:\|[^}]*)?\}/g, "$1").trim();
      zh = zh.replace(/\{@[a-zA-Z0-9_]+\s+([^|}]+)(?:\|[^}]*)?\}/g, "$1").trim();

      nextDepth = namedDepth + 1;
      nextParentEn = en || parentEn;

      // Prune non-rule subtrees completely
      if (!en || /^[A-Z]$/.test(en) || /^\(\d+\)/.test(en) || SKIP_BOOK_SECTION_EN_EXACT.has(en)) {
        return;
      }
      if (
        parentEn &&
        (/^Step \d+:/.test(parentEn) ||
          parentEn === "Lifestyle Expenses" ||
          parentEn === "Light Armor" ||
          parentEn === "Medium Armor" ||
          parentEn === "Heavy Armor")
      ) {
        return;
      }

      const isGearCatalogContainer =
        en === "Adventuring Gear" || parentEn === "Adventuring Gear" || parentEn === "Artisan's Tools" || parentEn === "Other Tools";
      const isHighSignalGearRule =
        /^(?:Potion of Healing|Spell Scroll|Healer's Kit)\b/i.test(en) ||
        /^(?:治疗药水|法术卷轴|医疗包)/.test(zh);
      const hasPriceTag =
        /\(\s*[\d,]+(?:\s*(?:cp|sp|ep|gp|pp))\s*\)/i.test(en) ||
        /[（(][^）)]*(?:CP|SP|EP|GP|PP|多种|多类)[^）)]*[）)]/i.test(zh);

      let skipSelf = false;
      if (en === "Adventuring Gear") {
        // Skip the generic wrapper itself, but still recurse to capture Potion of Healing / Spell Scroll
        skipSelf = true;
      } else if ((isGearCatalogContainer || hasPriceTag) && !isHighSignalGearRule) {
        skipSelf = true;
      } else if (nextDepth === 3 && SKIP_REPEATED_DEPTH3_EN.has(en)) {
        skipSelf = true;
      }

      const maxAllowedDepth = node.type === "inset" ? 4 : 3;
      if (!skipSelf && nextDepth >= 1 && nextDepth <= maxAllowedDepth) {
        if (isHighSignalGearRule) {
          en = stripPriceSuffixEn(en);
          zh = stripPriceSuffixZh(zh);
        }
        // Fix kiwee book-xphb weapon property "Light" mistranslated as "光线" on node 646
        if (source === "XPHB" && node.id === "646" && en === "Light" && zh === "光线") {
          zh = "轻型";
        }
        const identifier = toSlugIdentifier(en || zh);
        if (en && identifier) {
          const id = registerUniqueId(`rule:book:${identifier}:${source.toLowerCase()}:${node.id.toLowerCase()}`);
          out.push({
            id,
            kind: "rule",
            identifier,
            en,
            zh,
            s: source,
            r: ruleset,
            cat: "book-section",
            loc: {
              file,
              sectionId: node.id,
            },
          });
        }
      }
    }

    if (nextDepth < 3 && hasEntries) {
      for (const child of node.entries) {
        walk(child, nextDepth, nextParentEn);
      }
    } else if (nextDepth === 3 && hasEntries) {
      for (const child of node.entries) {
        if (child && typeof child === "object" && (child.type === "inset" || !child.name)) {
          walk(child, nextDepth, nextParentEn);
        }
      }
    }
  }

  for (const chIdx of chapterIndices) {
    const chapter = chapters[chIdx];
    if (!chapter?.entries) continue;
    walk(chapter.entries, 0, "");
  }

  return out;
}

async function main() {
  const classIndex = await fetchJson(`${PRIMARY_ORIGIN}/data/class/index.json`);
  const spellIndex = await fetchJson(`${PRIMARY_ORIGIN}/data/spells/index.json`);
  const spellSources = await fetchJson(`${PRIMARY_ORIGIN}/data/spells/sources.json`).catch(() => null);

  const seenIds = new Set();
  const classEntries = [];
  const subclassEntries = [];
  const spellEntries = [];
  const featEntries = [];
  const ruleEntries = [];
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

  // 3. Feats (data/feats.json)
  const [featsCn, featsEn] = await Promise.all([
    fetchJson(`${PRIMARY_ORIGIN}/data/feats.json`),
    fetchEnglishDataFile("data/feats.json"),
  ]);
  const enFeatByKey = new Map();
  for (const ef of featsEn?.feat ?? []) {
    const en = String(ef.name ?? "").trim();
    const s = String(ef.source ?? "PHB").trim().toLowerCase();
    if (en) enFeatByKey.set(`${en.toLowerCase()}|${s}`, ef);
  }
  for (const rawFeat of featsCn?.feat ?? []) {
    const s = String(rawFeat.source ?? "PHB").trim();
    if (isExcludedSource(s)) continue;
    const rawName = String(rawFeat.name ?? "").trim();
    const enCandidate = String(rawFeat.ENG_name ?? (!hasCjk(rawName) ? rawName : "")).trim();
    const enFallback = enCandidate ? enFeatByKey.get(`${enCandidate.toLowerCase()}|${s.toLowerCase()}`) : undefined;
    const en = enCandidate || String(enFallback?.name ?? "").trim();
    const zh = hasCjk(rawName) ? rawName : "";
    const identifier = toSlugIdentifier(en || rawName);
    if (!en || !identifier) continue;

    const r = inferRuleset(rawFeat);
    const cat = typeof rawFeat.category === "string" && rawFeat.category.trim() ? rawFeat.category.trim() : "";
    const id = registerUniqueId(`feat:${identifier}:${s.toLowerCase()}`);
    const entry = {
      id,
      kind: "feat",
      identifier,
      en,
      zh,
      s,
      r,
      ...(cat ? { cat } : {}),
    };
    featEntries.push(entry);
  }

  // 4. Rules (discrete 5e.tools rule JSONs + core PHB/XPHB rulebook subsections)
  const [
    condCn,
    condEn,
    actionsCn,
    actionsEn,
    variantRulesCn,
    variantRulesEn,
    hazardsCn,
    hazardsEn,
    itemsBaseCn,
    itemsBaseEn,
    bookPhbCn,
    bookPhbEn,
    bookXphbCn,
    bookXphbEn,
  ] = await Promise.all([
    fetchJson(`${PRIMARY_ORIGIN}/data/conditionsdiseases.json`),
    fetchEnglishDataFile("data/conditionsdiseases.json"),
    fetchJson(`${PRIMARY_ORIGIN}/data/actions.json`),
    fetchEnglishDataFile("data/actions.json"),
    fetchJson(`${PRIMARY_ORIGIN}/data/variantrules.json`),
    fetchEnglishDataFile("data/variantrules.json"),
    fetchJson(`${PRIMARY_ORIGIN}/data/trapshazards.json`),
    fetchEnglishDataFile("data/trapshazards.json"),
    fetchJson(`${PRIMARY_ORIGIN}/data/items-base.json`),
    fetchEnglishDataFile("data/items-base.json"),
    fetchJson(`${PRIMARY_ORIGIN}/data/book/book-phb.json`, 40000),
    fetchEnglishDataFile("data/book/book-phb.json", 40000),
    fetchJson(`${PRIMARY_ORIGIN}/data/book/book-xphb.json`, 40000),
    fetchEnglishDataFile("data/book/book-xphb.json", 40000),
  ]);

  function indexDiscreteRuleArray({ cnArray, enArray, file, arrayKey, resolveCategory, allowedSources }) {
    const enLookup = new Map();
    for (const er of enArray ?? []) {
      const en = String(er.name ?? er.entries?.[0]?.name ?? "").trim();
      const s = String(er.source ?? "PHB").trim().toLowerCase();
      if (en) enLookup.set(`${en.toLowerCase()}|${s}`, er);
      if (er.abbreviation) {
        enLookup.set(`abbr:${String(er.abbreviation).toLowerCase()}|${s}`, er);
      }
    }

    for (const rec of cnArray ?? []) {
      const s = String(rec.source ?? "PHB").trim();
      if (isExcludedSource(s)) continue;
      if (allowedSources && !allowedSources.has(s.toUpperCase())) continue;

      const abbr = typeof rec.abbreviation === "string" && rec.abbreviation.trim() ? rec.abbreviation.trim() : "";
      const e0 = Array.isArray(rec.entries) && rec.entries[0] && typeof rec.entries[0] === "object" ? rec.entries[0] : null;

      const rawName = String(rec.name ?? e0?.name ?? "").trim();
      const enDirect = String(rec.ENG_name ?? e0?.ENG_name ?? (!hasCjk(rawName) ? rawName : "")).trim();
      const enFallback =
        (abbr ? enLookup.get(`abbr:${abbr.toLowerCase()}|${s.toLowerCase()}`) : undefined) ??
        (enDirect ? enLookup.get(`${enDirect.toLowerCase()}|${s.toLowerCase()}`) : undefined);
      const enFallbackName = String(enFallback?.name ?? enFallback?.entries?.[0]?.name ?? "").trim();

      let en = enDirect || enFallbackName;
      if (arrayKey === "itemProperty" && en) {
        // Capitalize lowercase "special" -> "Special" on itemProperty S|PHB
        en = en.charAt(0).toUpperCase() + en.slice(1);
      }
      const zh = hasCjk(rawName) ? rawName : "";
      const identifier = toSlugIdentifier(en || rawName);
      if (!en || !identifier) continue;

      const r = inferRuleset(rec);
      const cat = typeof resolveCategory === "function" ? resolveCategory(rec) : resolveCategory;
      const id = registerUniqueId(
        `rule:${cat}:${identifier}:${s.toLowerCase()}${abbr ? `:${abbr.toLowerCase()}` : ""}`,
      );
      const loc = {
        file,
        arrayKey,
        ...(abbr ? { abbreviation: abbr } : {}),
      };

      ruleEntries.push({
        id,
        kind: "rule",
        identifier,
        en,
        zh,
        s,
        r,
        cat,
        loc,
      });
    }
  }

  indexDiscreteRuleArray({
    cnArray: condCn?.condition,
    enArray: condEn?.condition,
    file: "conditionsdiseases.json",
    arrayKey: "condition",
    resolveCategory: "condition",
  });
  indexDiscreteRuleArray({
    cnArray: condCn?.status,
    enArray: condEn?.status,
    file: "conditionsdiseases.json",
    arrayKey: "status",
    resolveCategory: "status",
  });
  indexDiscreteRuleArray({
    cnArray: actionsCn?.action,
    enArray: actionsEn?.action,
    file: "actions.json",
    arrayKey: "action",
    resolveCategory: "action",
  });
  indexDiscreteRuleArray({
    cnArray: variantRulesCn?.variantrule,
    enArray: variantRulesEn?.variantrule,
    file: "variantrules.json",
    arrayKey: "variantrule",
    resolveCategory: (rec) => (rec?.ruleType === "C" ? "core-glossary" : "variant-rule"),
  });
  indexDiscreteRuleArray({
    cnArray: hazardsCn?.hazard,
    enArray: hazardsEn?.hazard,
    file: "trapshazards.json",
    arrayKey: "hazard",
    resolveCategory: "hazard",
    allowedSources: HAZARD_ALLOWED_SOURCES,
  });
  indexDiscreteRuleArray({
    cnArray: itemsBaseCn?.itemMastery,
    enArray: itemsBaseEn?.itemMastery,
    file: "items-base.json",
    arrayKey: "itemMastery",
    resolveCategory: "weapon-mastery",
  });
  indexDiscreteRuleArray({
    cnArray: itemsBaseCn?.itemProperty,
    enArray: itemsBaseEn?.itemProperty,
    file: "items-base.json",
    arrayKey: "itemProperty",
    resolveCategory: "weapon-property",
    allowedSources: WEAPON_PROPERTY_ALLOWED_SOURCES,
  });

  const phbBookRules = extractRuleBookSections({
    cnBook: bookPhbCn,
    enBook: bookPhbEn,
    file: "book/book-phb.json",
    source: "PHB",
    ruleset: "2014",
    chapterIndices: PHB_RULE_CHAPTERS,
    registerUniqueId,
  });
  const xphbBookRules = extractRuleBookSections({
    cnBook: bookXphbCn,
    enBook: bookXphbEn,
    file: "book/book-xphb.json",
    source: "XPHB",
    ruleset: "2024",
    chapterIndices: XPHB_RULE_CHAPTERS,
    registerUniqueId,
  });
  ruleEntries.push(...phbBookRules, ...xphbBookRules);

  classEntries.sort((a, b) => a.identifier.localeCompare(b.identifier) || a.s.localeCompare(b.s));
  subclassEntries.sort(
    (a, b) =>
      a.cls.localeCompare(b.cls) ||
      a.identifier.localeCompare(b.identifier) ||
      a.s.localeCompare(b.s),
  );
  spellEntries.sort((a, b) => a.identifier.localeCompare(b.identifier) || a.s.localeCompare(b.s));
  featEntries.sort((a, b) => a.identifier.localeCompare(b.identifier) || a.s.localeCompare(b.s));
  ruleEntries.sort(
    (a, b) =>
      a.identifier.localeCompare(b.identifier) ||
      a.cat.localeCompare(b.cat) ||
      a.s.localeCompare(b.s) ||
      a.id.localeCompare(b.id),
  );

  const allEntries = [...classEntries, ...subclassEntries, ...spellEntries, ...featEntries, ...ruleEntries];
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  const payload = JSON.stringify(allEntries);
  writeFileSync(OUTPUT_PATH, payload, "utf8");

  console.log(`Origin: ${PRIMARY_ORIGIN}`);
  console.log(`Loaded class files (${loadedClassFiles.length}): ${loadedClassFiles.join(", ")}`);
  console.log(`Loaded spell books (${loadedSpellBooks.length}): ${loadedSpellBooks.join(", ")}`);
  console.log(
    `Loaded rule sections: discrete=${ruleEntries.length - phbBookRules.length - xphbBookRules.length}, phbBook=${phbBookRules.length}, xphbBook=${xphbBookRules.length}`,
  );
  console.log(
    `Counts: classes=${classEntries.length}, subclasses=${subclassEntries.length}, spells=${spellEntries.length}, feats=${featEntries.length}, rules=${ruleEntries.length}, total=${allEntries.length}`,
  );
  console.log(`Wrote ${payload.length} bytes (${(payload.length / 1024).toFixed(1)} KB) to ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
