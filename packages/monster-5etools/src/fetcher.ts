import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { findIndexEntry } from "./search.js";
import { checkTextTagIntegrity, flattenEntriesToText, hasCjk } from "./tags.js";
import type {
  FetchOptions,
  RawMonster,
  RawMonsterCopy,
  RawMonsterEntry,
  ResolvedMonsterSource,
  ResolveMonsterInput,
} from "./types.js";

export const DEFAULT_BASE_URLS: readonly string[] = [
  "https://5e.kiwee.top",
  "https://cdn.jsdelivr.net/gh/5etools-mirror-3/5etools-src@main",
  "https://raw.githubusercontent.com/5etools-mirror-3/5etools-src/main",
];

const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_COPY_DEPTH = 10;

interface BestiaryBookFile {
  monster?: RawMonster[];
}

function getBaseUrls(options?: FetchOptions): string[] {
  if (options?.baseUrls && options.baseUrls.length > 0) {
    return options.baseUrls.map((u) => u.replace(/\/+$/, ""));
  }
  const envUrls = process.env.ARCANEDESK_5ETOOLS_BASE_URLS;
  if (envUrls && envUrls.trim()) {
    const parsed = envUrls
      .split(",")
      .map((u) => u.trim().replace(/\/+$/, ""))
      .filter(Boolean);
    if (parsed.length > 0) return parsed;
  }
  return [...DEFAULT_BASE_URLS];
}

const inflightFetches = new Map<string, Promise<unknown>>();
const customInflightFetches = new WeakMap<typeof fetch, Map<string, Promise<unknown>>>();

export function resolveDefaultCacheDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  uid?: number | string,
): string {
  if (platform === "win32" && typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) {
    return join(env.LOCALAPPDATA.trim(), "ArcaneDesk", "5etools-cache");
  }
  if (platform === "darwin" && typeof home === "string" && home.trim()) {
    return join(home.trim(), "Library", "Caches", "ArcaneDesk", "5etools-cache");
  }
  if (typeof env.XDG_CACHE_HOME === "string" && env.XDG_CACHE_HOME.trim()) {
    return join(env.XDG_CACHE_HOME.trim(), "arcanedesk", "5etools-cache");
  }
  const resolvedUid = uid ?? (typeof process.getuid === "function" ? process.getuid() : "user");
  return join(tmpdir(), `arcanedesk-5etools-cache-${resolvedUid}`);
}

function getCacheDir(options?: FetchOptions): string {
  return options?.cacheDir ?? resolveDefaultCacheDir();
}

function cacheFilePath(cacheDir: string, origin: string, relativePath: string): string {
  const originHash = createHash("sha256").update(origin).digest("hex").slice(0, 12);
  const safePath = relativePath.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return join(cacheDir, `${originHash}__${safePath}`);
}

async function readDiskCache<T>(filePath: string, ttlMs: number): Promise<T | null> {
  try {
    const stats = await stat(filePath);
    if (Date.now() - stats.mtimeMs > ttlMs) {
      return null;
    }
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeDiskCache(filePath: string, cacheDir: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await writeFile(tmpPath, JSON.stringify(data), "utf8");
    await rename(tmpPath, filePath);
  } catch {
    // Best-effort cache write; clean up partial temp file and ignore read-only or transient filesystem errors.
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

function getInflightMap(options?: FetchOptions): Map<string, Promise<unknown>> {
  if (!options?.fetchImpl) {
    return inflightFetches;
  }
  let map = customInflightFetches.get(options.fetchImpl);
  if (!map) {
    map = new Map<string, Promise<unknown>>();
    customInflightFetches.set(options.fetchImpl, map);
  }
  return map;
}

async function fetchJsonCached<T>(
  origin: string,
  relativePath: string,
  options: FetchOptions | undefined,
): Promise<T> {
  const cacheDir = getCacheDir(options);
  const ttlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const cleanRel = relativePath.replace(/^\/+/, "");
  const filePath = cacheFilePath(cacheDir, origin, cleanRel);

  if (ttlMs > 0) {
    const cached = await readDiskCache<T>(filePath, ttlMs);
    if (cached !== null) {
      return cached;
    }
  }

  const url = `${origin}/${cleanRel}`;
  const inflightMap = getInflightMap(options);
  const inflightKey = `${cacheDir}::${url}`;
  const existing = inflightMap.get(inflightKey);
  if (existing) {
    return (await existing) as T;
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;

  const task = (async (): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(url, {
        signal: controller.signal,
        headers: { "user-agent": "arcanedesk-monster-5etools/0.1" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${url}`);
      }
      const json = (await response.json()) as T;
      if (ttlMs > 0) {
        await writeDiskCache(filePath, cacheDir, json);
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  })();

  inflightMap.set(inflightKey, task);
  try {
    return await task;
  } finally {
    inflightMap.delete(inflightKey);
  }
}

function lookupBookFile(indexMap: Record<string, string>, source: string): string | null {
  if (indexMap[source]) return indexMap[source] ?? null;
  const lower = source.toLowerCase();
  for (const [key, file] of Object.entries(indexMap)) {
    if (key.toLowerCase() === lower) return file;
  }
  return null;
}

function findMonsterInBook(
  monsters: RawMonster[],
  candidates: string[],
  source: string,
): RawMonster | null {
  const lowerCandidates = new Set(candidates.map((c) => c.trim().toLowerCase()).filter(Boolean));
  const lowerSource = source.trim().toLowerCase();

  // First pass: exact name + source match
  for (const m of monsters) {
    const mSource = String(m.source ?? "").toLowerCase();
    if (mSource && mSource !== lowerSource) continue;
    const en = String(m.ENG_name ?? "").toLowerCase();
    const name = String(m.name ?? "").toLowerCase();
    if ((en && lowerCandidates.has(en)) || (name && lowerCandidates.has(name))) {
      return m;
    }
  }

  // Second pass: name match regardless of source casing/tag inside the book
  for (const m of monsters) {
    const en = String(m.ENG_name ?? "").toLowerCase();
    const name = String(m.name ?? "").toLowerCase();
    if ((en && lowerCandidates.has(en)) || (name && lowerCandidates.has(name))) {
      return m;
    }
  }

  return null;
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function replaceTextInNode(node: unknown, regex: RegExp, replacement: string): unknown {
  if (typeof node === "string") {
    return node.replace(regex, replacement);
  }
  if (Array.isArray(node)) {
    return node.map((item) => replaceTextInNode(item, regex, replacement));
  }
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = replaceTextInNode(v, regex, replacement);
    }
    return out;
  }
  return node;
}

function applySingleMod(target: Record<string, unknown>, prop: string, mod: Record<string, unknown>): void {
  const mode = String(mod.mode ?? "");

  if (mode === "replaceArr") {
    const arr = Array.isArray(target[prop]) ? [...(target[prop] as unknown[])] : [];
    const items = Array.isArray(mod.items) ? mod.items : mod.items !== undefined ? [mod.items] : [];
    const replaceSpec = mod.replace;

    let idx = -1;
    if (typeof replaceSpec === "string") {
      idx = arr.findIndex(
        (el) => el && typeof el === "object" && String((el as RawMonsterEntry).name ?? "").toLowerCase() === replaceSpec.toLowerCase(),
      );
    } else if (replaceSpec && typeof replaceSpec === "object") {
      const specObj = replaceSpec as Record<string, unknown>;
      if (typeof specObj.index === "number") {
        idx = specObj.index;
      } else if (typeof specObj.regex === "string") {
        const re = new RegExp(specObj.regex, typeof specObj.flags === "string" ? specObj.flags : "i");
        idx = arr.findIndex(
          (el) => el && typeof el === "object" && re.test(String((el as RawMonsterEntry).name ?? "")),
        );
      }
    }
    if (idx >= 0 && idx < arr.length) {
      arr.splice(idx, 1, ...deepClone(items));
      target[prop] = arr;
    }
    return;
  }

  if (mode === "appendArr") {
    const arr = Array.isArray(target[prop]) ? [...(target[prop] as unknown[])] : [];
    const items = Array.isArray(mod.items) ? mod.items : mod.items !== undefined ? [mod.items] : [];
    arr.push(...deepClone(items));
    target[prop] = arr;
    return;
  }

  if (mode === "prependArr") {
    const arr = Array.isArray(target[prop]) ? [...(target[prop] as unknown[])] : [];
    const items = Array.isArray(mod.items) ? mod.items : mod.items !== undefined ? [mod.items] : [];
    arr.unshift(...deepClone(items));
    target[prop] = arr;
    return;
  }

  if (mode === "removeArr") {
    if (!Array.isArray(target[prop])) return;
    const namesRaw = mod.names ?? mod.items;
    const names = Array.isArray(namesRaw) ? namesRaw : namesRaw !== undefined ? [namesRaw] : [];
    const nameSet = new Set(names.map((n) => String(n).toLowerCase()));
    target[prop] = (target[prop] as unknown[]).filter((el) => {
      if (typeof el === "string") return !nameSet.has(el.toLowerCase());
      if (el && typeof el === "object") {
        const n = String((el as RawMonsterEntry).name ?? "").toLowerCase();
        return !nameSet.has(n);
      }
      return true;
    });
    return;
  }

  if (mode === "replaceTxt") {
    const replaceStr = typeof mod.replace === "string" ? mod.replace : "";
    const withStr = typeof mod.with === "string" ? mod.with : "";
    if (!replaceStr) return;
    const flags = typeof mod.flags === "string" ? mod.flags : "g";
    const regex = new RegExp(replaceStr, flags);
    if (prop === "*") {
      for (const key of ["trait", "action", "bonus", "reaction", "legendary", "mythic", "spellcasting"]) {
        if (target[key] !== undefined) {
          target[key] = replaceTextInNode(target[key], regex, withStr);
        }
      }
    } else if (target[prop] !== undefined) {
      target[prop] = replaceTextInNode(target[prop], regex, withStr);
    }
    return;
  }

  if (mode === "scalarAddProp") {
    const subProp = typeof mod.prop === "string" ? mod.prop : null;
    const scalar = Number(mod.scalar ?? 0);
    if (!Number.isFinite(scalar)) return;
    if (subProp && target[prop] && typeof target[prop] === "object") {
      const container = target[prop] as Record<string, unknown>;
      if (typeof container[subProp] === "number") {
        container[subProp] = (container[subProp] as number) + scalar;
      }
    } else if (typeof target[prop] === "number") {
      target[prop] = (target[prop] as number) + scalar;
    }
    return;
  }

  if (mode === "scalarMultProp") {
    const subProp = typeof mod.prop === "string" ? mod.prop : null;
    const scalar = Number(mod.scalar ?? 1);
    const floor = Boolean(mod.floor);
    if (!Number.isFinite(scalar)) return;
    const apply = (val: number): number => (floor ? Math.floor(val * scalar) : val * scalar);
    if (subProp && target[prop] && typeof target[prop] === "object") {
      const container = target[prop] as Record<string, unknown>;
      if (typeof container[subProp] === "number") {
        container[subProp] = apply(container[subProp] as number);
      }
    } else if (typeof target[prop] === "number") {
      target[prop] = apply(target[prop] as number);
    }
    return;
  }
}

function applyCopyMods(merged: Record<string, unknown>, copySpec: RawMonsterCopy): void {
  const mods = copySpec._mod;
  if (!mods || typeof mods !== "object") return;
  for (const [prop, rawMod] of Object.entries(mods)) {
    const modList = Array.isArray(rawMod) ? rawMod : [rawMod];
    for (const item of modList) {
      if (item && typeof item === "object") {
        try {
          applySingleMod(merged, prop, item as Record<string, unknown>);
        } catch {
          // Complex or unsupported _mod operations fail gracefully.
        }
      }
    }
  }
}

async function resolveCopyRecursive(
  monster: RawMonster,
  origin: string,
  indexMap: Record<string, string>,
  options: FetchOptions | undefined,
  depth = 0,
): Promise<RawMonster> {
  if (!monster._copy || depth >= MAX_COPY_DEPTH) {
    return monster;
  }

  const copySpec = monster._copy;
  const parentBookFile = lookupBookFile(indexMap, copySpec.source);
  if (!parentBookFile) {
    return monster;
  }

  const parentBook = await fetchJsonCached<BestiaryBookFile>(
    origin,
    `data/bestiary/${parentBookFile}`,
    options,
  );
  const parentMonsters = Array.isArray(parentBook?.monster) ? parentBook.monster : [];
  const rawParent = findMonsterInBook(parentMonsters, [copySpec.name], copySpec.source);
  if (!rawParent) {
    return monster;
  }

  const resolvedParent = await resolveCopyRecursive(rawParent, origin, indexMap, options, depth + 1);
  const merged: Record<string, unknown> = deepClone(resolvedParent);

  for (const [key, value] of Object.entries(monster)) {
    if (key === "_copy") continue;
    merged[key] = deepClone(value);
  }

  applyCopyMods(merged, copySpec);
  delete merged._copy;

  return merged as RawMonster;
}

function checkRecordIntegrity(record: RawMonster): string | null {
  if (!record.name || !String(record.name).trim()) {
    return "Record is missing name";
  }
  if (record.hp === undefined && record.ac === undefined) {
    return "Record is missing both hp and ac";
  }

  const entrySections = [
    record.trait,
    record.action,
    record.bonus,
    record.reaction,
    record.legendary,
    record.mythic,
  ];

  for (const section of entrySections) {
    if (!Array.isArray(section)) continue;
    for (const entry of section) {
      const text = flattenEntriesToText(entry?.entries);
      if (!text) continue;
      const err = checkTextTagIntegrity(text);
      if (err) return err;
    }
  }

  return null;
}

export async function resolveMonsterSource(
  input: ResolveMonsterInput,
  options?: FetchOptions,
): Promise<ResolvedMonsterSource> {
  if (!input.id && !input.name) {
    throw new Error("resolveMonsterSource requires either `id` or `name`.");
  }

  const indexEntry = findIndexEntry(input);
  const targetSource = input.source?.trim() || indexEntry?.s || "MM";
  const targetEnName = indexEntry?.en || input.name?.trim() || "";
  const targetZhName = indexEntry?.zh;
  const searchCandidates = Array.from(
    new Set([targetEnName, targetZhName ?? "", input.name?.trim() ?? ""].filter(Boolean)),
  );

  const baseUrls = getBaseUrls(options);
  const errors: string[] = [];

  for (let i = 0; i < baseUrls.length; i++) {
    const origin = baseUrls[i]!;
    const isPrimary = i === 0;
    try {
      const indexMap = await fetchJsonCached<Record<string, string>>(
        origin,
        "data/bestiary/index.json",
        options,
      );
      const bookFile = lookupBookFile(indexMap, targetSource);
      if (!bookFile) {
        errors.push(`${origin}: source "${targetSource}" not found in bestiary/index.json`);
        continue;
      }

      const bookData = await fetchJsonCached<BestiaryBookFile>(
        origin,
        `data/bestiary/${bookFile}`,
        options,
      );
      const monsters = Array.isArray(bookData?.monster) ? bookData.monster : [];
      const found = findMonsterInBook(monsters, searchCandidates, targetSource);
      if (!found) {
        errors.push(`${origin}: monster "${searchCandidates[0] ?? input.id}" not found in ${bookFile}`);
        continue;
      }

      const resolvedRecord = await resolveCopyRecursive(found, origin, indexMap, options);
      const integrityError = checkRecordIntegrity(resolvedRecord);
      if (integrityError) {
        errors.push(`${origin}: integrity check failed (${integrityError})`);
        continue;
      }

      const enName = String(resolvedRecord.ENG_name ?? targetEnName ?? resolvedRecord.name).trim();
      const recordHasCjk = hasCjk(String(resolvedRecord.name ?? ""));
      const zhName = recordHasCjk ? String(resolvedRecord.name).trim() : targetZhName;
      const fellBackToEnglish = !isPrimary || (!recordHasCjk && Boolean(targetZhName));

      const result: ResolvedMonsterSource = {
        record: resolvedRecord,
        origin,
        enName,
        source: String(resolvedRecord.source ?? targetSource).trim(),
        fellBackToEnglish,
      };
      if (zhName) result.zhName = zhName;
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${origin}: ${msg}`);
    }
  }

  throw new Error(
    `Failed to resolve monster "${input.id ?? input.name}" (source: ${targetSource}) across all mirrors:\n- ${errors.join("\n- ")}`,
  );
}
