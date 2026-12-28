import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  MonsterIndexEntry,
  MonsterSearchHit,
  MonsterSearchInput,
  MonsterSearchResult,
  ResolveMonsterInput,
} from "./types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = resolve(__dirname, "../data/monster-index.json");

declare const __ARCANEDESK_MONSTER_INDEX__: MonsterIndexEntry[] | undefined;
declare const __ARCANEDESK_MONSTER_INDEX_JSON__: string | undefined;

const SOURCE_PRIORITY: Record<string, number> = {
  MM: 100,
  XMM: 95,
  MPMM: 90,
  VGM: 80,
  MTF: 78,
  FTD: 75,
  BGG: 72,
  PHB: 70,
  XPHB: 68,
};

/**
 * Common community aliases (English & Chinese) mapped to canonical English monster names.
 */
const BUILTIN_ALIASES: Record<string, string[]> = {
  "mind flayer": ["illithid", "夺心魔", "灵吸怪"],
  "intellect devourer": ["brain dog", "噬脑怪", "食脑怪"],
  bugbear: ["熊地精", "熊布哥"],
  beholder: ["眼魔"],
  goblin: ["哥布林", "地精"],
  kobold: ["狗头人"],
  owlbear: ["枭熊", "猫头鹰熊"],
  mimic: ["拟态怪", "宝箱怪"],
  "gelatinous cube": ["凝胶方块", "凝胶怪", "史莱姆方块"],
  tarrasque: ["泰拉斯奎", "泰拉斯奎巨兽"],
  lich: ["巫妖"],
  vampire: ["吸血鬼"],
  troll: ["巨魔"],
  werewolf: ["狼人"],
  "displacer beast": ["移位兽"],
  "rust monster": ["锈蚀怪", "食锈怪"],
  "aboleth": ["底栖魔鱼"],
  "strahd von zarovich": ["施特拉德", "斯特拉德"],
};

let cachedIndex: MonsterIndexEntry[] | null = null;

export function getMonsterIndex(): MonsterIndexEntry[] {
  if (!cachedIndex) {
    const parsed: MonsterIndexEntry[] =
      typeof __ARCANEDESK_MONSTER_INDEX_JSON__ === "string"
        ? (JSON.parse(__ARCANEDESK_MONSTER_INDEX_JSON__) as MonsterIndexEntry[])
        : typeof __ARCANEDESK_MONSTER_INDEX__ !== "undefined"
          ? __ARCANEDESK_MONSTER_INDEX__
          : (JSON.parse(readFileSync(INDEX_PATH, "utf8")) as MonsterIndexEntry[]);
    cachedIndex = parsed.map((entry) => {
      const extra = BUILTIN_ALIASES[entry.en.toLowerCase()];
      if (!extra) return entry;
      const merged = Array.from(new Set([...(entry.aliases ?? []), ...extra]));
      return { ...entry, aliases: merged };
    });
  }
  return cachedIndex;
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/['’`\-_]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getSourceWeight(source: string): number {
  return SOURCE_PRIORITY[source.toUpperCase()] ?? 50;
}

function scoreEntry(entry: MonsterIndexEntry, rawQuery: string, normQuery: string, tokens: string[]): number {
  const idLower = entry.id.toLowerCase();
  const enLower = entry.en.toLowerCase();
  const enNorm = normalizeText(entry.en);
  const zh = entry.zh ?? "";
  const zhLower = zh.toLowerCase();
  const aliases = entry.aliases ?? [];

  // Exact matches
  if (idLower === rawQuery) return 1000;
  if (enLower === rawQuery || enNorm === normQuery || (zhLower && zhLower === rawQuery)) {
    return 900;
  }
  for (const alias of aliases) {
    const aliasLower = alias.toLowerCase();
    if (aliasLower === rawQuery || normalizeText(alias) === normQuery) {
      return 850;
    }
  }

  // Prefix matches
  if (enLower.startsWith(rawQuery) || enNorm.startsWith(normQuery) || (zhLower && zhLower.startsWith(rawQuery))) {
    return 700;
  }
  for (const alias of aliases) {
    if (alias.toLowerCase().startsWith(rawQuery) || normalizeText(alias).startsWith(normQuery)) {
      return 650;
    }
  }

  // Word-boundary match in English name
  const enWords = enNorm.split(" ");
  if (enWords.some((word) => word === normQuery || word.startsWith(normQuery))) {
    return 600;
  }

  // Substring matches
  if (enLower.includes(rawQuery) || enNorm.includes(normQuery) || (zhLower && zhLower.includes(rawQuery))) {
    return 500;
  }
  for (const alias of aliases) {
    if (alias.toLowerCase().includes(rawQuery) || normalizeText(alias).includes(normQuery)) {
      return 450;
    }
  }

  // Multi-token AND match across en + zh + aliases
  if (tokens.length > 1) {
    const haystack = `${enNorm} ${zhLower} ${aliases.map((a) => normalizeText(a)).join(" ")}`;
    if (tokens.every((token) => haystack.includes(token))) {
      return 400;
    }
  }

  return 0;
}

export function searchMonsters(input: MonsterSearchInput): MonsterSearchResult {
  const query = String(input.query ?? "").trim();
  const limitRaw = input.limit ?? 10;
  const limit = Math.max(1, Math.min(30, Math.floor(Number.isFinite(limitRaw) ? limitRaw : 10)));
  const sourceFilter = input.source?.trim().toLowerCase();

  if (!query) {
    return { query: "", total: 0, results: [] };
  }

  const rawQuery = query.toLowerCase();
  const normQuery = normalizeText(query);
  const tokens = normQuery.split(" ").filter(Boolean);
  const index = getMonsterIndex();

  const matches: Array<{ hit: MonsterSearchHit; sourceWeight: number }> = [];

  for (const entry of index) {
    if (sourceFilter && entry.s.toLowerCase() !== sourceFilter) {
      continue;
    }
    const score = scoreEntry(entry, rawQuery, normQuery, tokens);
    if (score <= 0) continue;

    const hit: MonsterSearchHit = {
      id: entry.id,
      en: entry.en,
      source: entry.s,
      cr: entry.cr ?? "",
      type: entry.t ?? "",
      size: entry.sz ?? "",
      score,
    };
    if (entry.zh) hit.zh = entry.zh;
    if (entry.aliases && entry.aliases.length > 0) hit.aliases = entry.aliases;

    matches.push({ hit, sourceWeight: getSourceWeight(entry.s) });
  }

  matches.sort((a, b) => {
    if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score;
    if (b.sourceWeight !== a.sourceWeight) return b.sourceWeight - a.sourceWeight;
    if (a.hit.en.length !== b.hit.en.length) return a.hit.en.length - b.hit.en.length;
    return a.hit.en.localeCompare(b.hit.en);
  });

  return {
    query,
    total: matches.length,
    results: matches.slice(0, limit).map((m) => m.hit),
  };
}

export function findIndexEntry(input: ResolveMonsterInput): MonsterIndexEntry | undefined {
  const index = getMonsterIndex();
  if (input.id) {
    const idLower = input.id.trim().toLowerCase();
    const byId = index.find((e) => e.id.toLowerCase() === idLower);
    if (byId) return byId;
  }

  if (input.name) {
    const searchInput: MonsterSearchInput = { query: input.name, limit: 1 };
    if (input.source) searchInput.source = input.source;
    const res = searchMonsters(searchInput);
    const top = res.results[0];
    if (top) {
      return index.find((e) => e.id === top.id);
    }
  }

  return undefined;
}
