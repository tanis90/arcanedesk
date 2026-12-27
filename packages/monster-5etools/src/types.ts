export interface MonsterIndexEntry {
  id: string;
  en: string;
  zh?: string;
  s: string;
  cr?: string;
  t?: string;
  sz?: string;
  aliases?: string[];
}

export interface MonsterSearchInput {
  query: string;
  source?: string;
  limit?: number;
}

export interface MonsterSearchHit {
  id: string;
  en: string;
  zh?: string;
  source: string;
  cr: string;
  type: string;
  size: string;
  aliases?: string[];
  score: number;
}

export interface MonsterSearchResult {
  query: string;
  total: number;
  results: MonsterSearchHit[];
}

export interface FetchOptions {
  baseUrls?: string[];
  cacheDir?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface RawMonsterEntry {
  name?: string;
  entries?: unknown[];
  type?: string;
  items?: unknown[];
  [key: string]: unknown;
}

export interface RawMonsterSpellcasting {
  name?: string;
  headerEntries?: unknown[];
  footerEntries?: unknown[];
  ability?: string;
  will?: unknown[];
  daily?: Record<string, unknown[]>;
  rest?: Record<string, unknown[]>;
  weekly?: Record<string, unknown[]>;
  yearly?: Record<string, unknown[]>;
  ritual?: unknown[];
  spells?: Record<string, { slots?: number; spells?: string[]; lower?: number }>;
  [key: string]: unknown;
}

export interface RawMonsterCopy {
  name: string;
  source: string;
  _mod?: Record<string, unknown>;
  _preserve?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RawMonster {
  name: string;
  ENG_name?: string;
  source: string;
  size?: string | string[];
  type?: string | { type: string | { choose?: string[] }; tags?: unknown[]; swarmSize?: string };
  alignment?: unknown[];
  ac?: unknown[];
  hp?: { average?: number; formula?: string; special?: string };
  speed?: Record<string, unknown>;
  str?: number;
  dex?: number;
  con?: number;
  int?: number;
  wis?: number;
  cha?: number;
  save?: Record<string, string>;
  skill?: Record<string, string>;
  senses?: string[];
  passive?: number;
  languages?: string[];
  cr?: string | number | { cr?: string; lair?: string; coven?: string };
  resist?: unknown[];
  immune?: unknown[];
  vulnerable?: unknown[];
  conditionImmune?: unknown[];
  trait?: RawMonsterEntry[];
  action?: RawMonsterEntry[];
  bonus?: RawMonsterEntry[];
  reaction?: RawMonsterEntry[];
  legendary?: RawMonsterEntry[];
  legendaryActions?: number;
  mythic?: RawMonsterEntry[];
  spellcasting?: RawMonsterSpellcasting[];
  _copy?: RawMonsterCopy;
  [key: string]: unknown;
}

export interface ResolveMonsterInput {
  id?: string;
  name?: string;
  source?: string;
}

export interface ResolvedMonsterSource {
  record: RawMonster;
  origin: string;
  zhName?: string;
  enName: string;
  source: string;
  fellBackToEnglish: boolean;
}

export interface MonsterOverrides {
  name?: string;
  hp?: number;
  ac?: number;
  cr?: number;
}

export interface ConvertMonsterOptions {
  overrides?: MonsterOverrides;
  zhName?: string;
}

export interface MonsterConversionSummary {
  name: string;
  enName: string;
  zhName?: string;
  source: string;
  cr: number;
  hp: number;
  ac: number;
  itemCount: number;
  activitiesCount: number;
  spellNames: string[];
}

export interface ConvertedMonster {
  actorData: Record<string, unknown>;
  itemsData: Record<string, unknown>[];
  summary: MonsterConversionSummary;
}

export interface ImportMonsterPayloadInput {
  id?: string;
  name?: string;
  source?: string;
  targetFolder?: string;
  overrides?: MonsterOverrides;
}

export interface ImportMonsterPayloadMeta {
  enName: string;
  zhName?: string;
  source: string;
  origin: string;
  fellBackToEnglish: boolean;
  targetFolder?: string;
}

export interface ImportMonsterPayloadResult {
  actorData: Record<string, unknown>;
  itemsData: Record<string, unknown>[];
  spellNames: string[];
  meta: ImportMonsterPayloadMeta;
}
