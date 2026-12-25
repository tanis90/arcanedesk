// Shared ground-truth Trial Evidence Bundle harvester for the M2 dual-track
// headless benchmark (Desk App + CLI tracks).
//
// This module is deliberately opinion-free: it records what actually happened
// (world documents, compendium pack indexes, builder/compendium sources, files
// on disk, the agent trace and runtime metrics) without judging whether the
// result is "good". Declarative Smart-Judge suites define a `rubric` and let an
// offline judge read the self-contained `trial-bundle.json`.
//
// Zero external dependencies: only Node built-ins plus the sibling
// `./cdp-target.mjs` helpers (`redactSecrets`, `classifyTargetProfile`).
//
// Public API:
//   - captureWorldSnapshot(cdp, { timeoutMs })   -> snapshot (never throws)
//   - diffWorldSnapshots(before, after)          -> deterministic diff
//   - captureFilesystemSnapshot(roots, { maxInlineBytes })
//   - diffFilesystemSnapshots(beforeFs, afterFs) -> per-root added/modified/deleted
//   - buildContextEnvelope(...)                  -> prompt / tools / skills / qa context
//   - writeTrialEvidenceBundle({...})            -> writes context-envelope.json,
//                                                   evidence-diff.json,
//                                                   trial-bundle.json
//   - toBlindEvidenceBundle(bundle, { blindId }) -> anonymized judge input
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { redactSecrets } from "./cdp-target.mjs";

export const TRIAL_BUNDLE_SCHEMA = "arcane.bench.trial-bundle.v1";
export const CONTEXT_ENVELOPE_SCHEMA = "arcane.bench.context-envelope.v1";
export const EVIDENCE_DIFF_SCHEMA = "arcane.bench.evidence-diff.v1";

/** Collections snapshotted from Foundry `game` documents (in display order). */
export const WORLD_COLLECTIONS = Object.freeze([
  "actors", "items", "scenes", "journal", "tables", "combats", "playlists", "folders",
]);

const DEFAULT_WORLD_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_INLINE_BYTES = 32_768;
const MAX_HASH_FILE_BYTES = 20 * 1024 * 1024; // > 20 MB: size-only marker, never load into memory
const MAX_TRACE_EMBED_BYTES = 2 * 1024 * 1024; // > 2 MB: keep all tool-call events, trim the rest
const TRACE_TAIL_LIMIT = 400;
const PREVIEW_EXTENSIONS = new Set([".json", ".md", ".txt", ".yaml", ".yml"]);
const PREVIEW_BASENAMES = new Set(["module.json", "world.json", "system.json", "options.json"]);
const SKIP_DIR_NAMES = new Set([".git", "node_modules"]);
const SKIP_EVIDENCE_FILES = new Set(["agent-trace.jsonl", "trial-bundle.json", "evidence-diff.json", "context-envelope.json"]);
const MAX_WALK_DEPTH = 32;
const MAX_WALK_ENTRIES = 50_000;

// ---------------------------------------------------------------------------
// Small deterministic helpers
// ---------------------------------------------------------------------------

/** Deterministic stable JSON serialization: object keys sorted recursively. */
export function stableStringify(value) {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

/** SHA-256 hex digest of a stable stringification, or null for null/undefined. */
export function hashValue(value) {
  if (value === null || value === undefined) return null;
  return crypto.createHash("sha256").update(stableStringify(value)).digest("hex");
}

/** Strip volatile `_stats` metadata so untouched documents hash identically. */
export function stripVolatileStats(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const clone = structuredClone(raw);
  if (clone._stats && typeof clone._stats === "object") {
    delete clone._stats.modifiedTime;
    delete clone._stats.lastModifiedBy;
    delete clone._stats.exportSource;
  }
  return clone;
}

function changedTopKeys(before = {}, after = {}) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...keys].filter((key) => stableStringify(before?.[key]) !== stableStringify(after?.[key])).sort();
}

function safeJsonClone(value) {
  if (value === undefined) return undefined;
  try { return structuredClone(value); } catch { return JSON.parse(JSON.stringify(value)); }
}

/** Deep-scrub every string through `redactSecrets` (used for all persisted artifacts). */
export function scrubSecrets(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubSecrets(item);
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// World snapshot (running inside the page via a single cdp.evaluate call)
// ---------------------------------------------------------------------------

/**
 * Page-side function body executed inside the target page. It returns a plain
 * JSON-serializable object because CDP `Runtime.evaluate` uses
 * `returnByValue: true`. It MUST be safe on any page (non-Foundry, lobby, or
 * `game.ready === false`): it never throws.
 */
function pageWorldSnapshotScript() {
  return `(async () => {
    const safe = (fn, fallback) => { try { const value = fn(); return value === undefined ? fallback : value; } catch { return fallback; } };
    const hashString = (text) => {
      // Small deterministic FNV-1a 64-bit hex (two 32-bit lanes) — enough to match
      // untouched documents without pulling crypto into the page.
      let h1 = 0x811c9dc5 >>> 0;
      let h2 = 0x9e3779b9 >>> 0;
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        h1 ^= code; h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= (code + i) & 0xff; h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
      }
      return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).repeat(2);
    };
    const stable = (value) => {
      if (value === undefined) return "undefined";
      if (value === null || typeof value !== "object") return JSON.stringify(value);
      if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
      return "{" + Object.keys(value).filter((k) => value[k] !== undefined).sort()
        .map((k) => JSON.stringify(k) + ":" + stable(value[k])).join(",") + "}";
    };
    const jsonClone = (value) => { try { return JSON.parse(JSON.stringify(value)); } catch { return null; } };
    const stripVolatile = (raw) => {
      if (!raw || typeof raw !== "object") return raw;
      let clone;
      try { clone = JSON.parse(JSON.stringify(raw)); } catch { return null; }
      if (clone && typeof clone === "object" && clone._stats && typeof clone._stats === "object") {
        delete clone._stats.modifiedTime;
        delete clone._stats.lastModifiedBy;
        delete clone._stats.exportSource;
      }
      return clone;
    };
    const toRaw = (doc) => {
      const raw = safe(() => JSON.parse(JSON.stringify(doc.toObject ? doc.toObject() : doc)), null);
      return raw;
    };
    const docId = (doc) => String(safe(() => doc.id ?? doc._id ?? "", ""));
    const docName = (doc) => String(safe(() => doc.name ?? "", ""));
    const docType = (doc) => String(safe(() => doc.type ?? doc.documentName ?? "", ""));
    const folderId = (doc) => safe(() => (doc.folder ? (doc.folder.id ?? doc.folder) : null), null);
    const docUuid = (doc) => String(safe(() => (typeof doc.uuid === "string" ? doc.uuid : ""), ""));
    const stamp = (raw) => { const c = stripVolatile(raw); return c ? hashString(stable(c)) : null; };

    const url = safe(() => String(globalThis.location?.href ?? ""), "");
    const pathname = safe(() => String(globalThis.location?.pathname ?? ""), "");
    const capturedAt = new Date().toISOString();
    const g = safe(() => globalThis.game, null);
    const isLobbyUrl = /\\/lobby\\.html$/i.test(pathname) || /(?:^|[\\/])lobby(?:\\.html)?$/i.test(pathname);
    const ready = Boolean(safe(() => g?.ready === true, false));

    const lobbySummary = () => {
      const cards = safe(() => [...document.querySelectorAll("[data-world-id], [data-campaign-id], .world-card, .campaign-card")]
        .map((el) => ({
          id: el.getAttribute?.("data-world-id") ?? el.getAttribute?.("data-campaign-id") ?? null,
          text: String(el.textContent ?? "").trim().slice(0, 160),
        })).filter((c) => c.text || c.id).slice(0, 50), []);
      const lobbyState = safe(() => jsonClone(globalThis.__MT_LOBBY_STATE__ ?? null), null);
      const auth = safe(() => typeof globalThis.__MT_AUTH__ === "boolean" ? globalThis.__MT_AUTH__ : null, null);
      const service = safe(() => Boolean(globalThis.__MT_LOBBY_SERVICE__), false);
      return {
        available: false,
        pageKind: isLobbyUrl ? "lobby" : "non-world",
        url,
        capturedAt,
        collections: {},
        packs: [],
        builderSources: null,
        lobby: { cards, lobbyState, auth, service },
      };
    };

    if (!ready || (!g?.collections && !g?.actors && !g?.scenes)) return lobbySummary();

    const collections = {};
    const nameMap = {
      actors: ["actors", "Actor"],
      items: ["items", "Item"],
      scenes: ["scenes", "Scene"],
      journal: ["journal", "JournalEntry"],
      tables: ["tables", "RollTable"],
      combats: ["combats", "Combat"],
      playlists: ["playlists", "Playlist"],
      folders: ["folders", "Folder"],
    };
    for (const [key, [collectionKey, documentType]] of Object.entries(nameMap)) {
      const docs = safe(() => {
        const col = g?.[collectionKey]
          ?? (typeof g?.collections?.get === "function" ? g.collections.get(documentType) : null)
          ?? g?.collections?.[collectionKey]
          ?? null;
        if (!col) return [];
        if (Array.isArray(col)) return [...col];
        if (Array.isArray(col.contents)) return [...col.contents];
        if (typeof col[Symbol.iterator] === "function") return [...col];
        return [];
      }, []);
      const rows = [];
      for (const doc of docs) {
        try {
          const raw = toRaw(doc);
          if (!raw) continue;
          const row = { id: docId(doc), uuid: docUuid(doc), name: docName(doc), type: docType(doc), folderId: folderId(doc), rawSource: raw, canonicalHash: stamp(raw), runtimeDerived: {} };
          if (key === "actors") {
            const itemsArr = safe(() => [...(doc.items?.contents ?? doc.items ?? [])], []);
            row.runtimeDerived = {
              ac: safe(() => doc.system?.attributes?.ac ?? null, null),
              hp: safe(() => doc.system?.attributes?.hp ?? null, null),
              cr: safe(() => doc.system?.details?.cr ?? null, null),
              spellLevel: safe(() => doc.system?.details?.spellLevel ?? doc.system?.attributes?.spellcasting ?? null, null),
              spells: safe(() => doc.system?.spells ?? null, null),
              itemSummaries: itemsArr.map((i) => {
                const activities = safe(() => i.system?.activities ?? {}, {});
                const activityList = Object.values(activities ?? {});
                return {
                  id: safe(() => i.id ?? i._id ?? null, null),
                  name: safe(() => i.name ?? "", ""),
                  type: safe(() => i.type ?? "", ""),
                  equipped: safe(() => i.system?.equipped ?? null, null),
                  identifier: safe(() => i.system?.identifier ?? null, null),
                  classIdentifier: safe(() => i.system?.classIdentifier ?? null, null),
                  activitiesCount: activityList.length,
                  activityTypes: activityList.map((a) => a?.type).filter(Boolean),
                  hasDamage: Boolean(safe(() => i.system?.damage?.base?.denomination, null) || activityList.some((a) => a?.damage?.parts?.length || a?.damage)),
                  hasSave: Boolean(activityList.some((a) => a?.save)),
                  effectsCount: safe(() => i.effects?.size ?? i.effects?.length ?? (Array.isArray(i.effects) ? i.effects.length : 0), 0),
                };
              }),
              activeEffects: safe(() => [...(doc.effects?.contents ?? doc.effects ?? [])].map((e) => ({
                id: e.id ?? e._id ?? null,
                name: e.name ?? "",
                disabled: Boolean(e.disabled),
                statuses: [...(e.statuses ?? [])],
              })), []),
            };
          } else if (key === "items") {
            const activities = safe(() => doc.system?.activities ?? {}, {});
            row.runtimeDerived = {
              type: safe(() => doc.type ?? null, null),
              identifier: safe(() => doc.system?.identifier ?? null, null),
              classIdentifier: safe(() => doc.system?.classIdentifier ?? null, null),
              advancement: safe(() => doc.system?.advancement ?? null, null),
              activitiesCount: Object.keys(activities ?? {}).length,
              effectsCount: safe(() => doc.effects?.size ?? 0, 0),
            };
          } else if (key === "journal") {
            const pages = safe(() => [...(doc.pages?.contents ?? doc.pages ?? [])], []);
            row.runtimeDerived = {
              ownership: safe(() => doc.ownership ?? null, null),
              pageCount: safe(() => doc.pages?.size ?? doc.pages?.length ?? pages.length, pages.length),
              pages: pages.map((p) => ({
                id: p.id ?? p._id ?? null,
                name: p.name ?? "",
                type: p.type ?? null,
                ownership: p.ownership ?? null,
                textContent: p.text?.content ?? null,
                src: p.src ?? null,
              })),
            };
          } else if (key === "scenes") {
            const tokens = safe(() => [...(doc.tokens?.contents ?? doc.tokens ?? [])], []);
            row.runtimeDerived = {
              active: Boolean(safe(() => doc.active, false)),
              navigation: Boolean(safe(() => doc.navigation, false)),
              width: safe(() => doc.width ?? null, null),
              height: safe(() => doc.height ?? null, null),
              backgroundSrc: safe(() => doc.background?.src ?? null, null),
              grid: safe(() => doc.grid ?? null, null),
              tokenCount: safe(() => doc.tokens?.size ?? tokens.length, tokens.length),
              wallCount: safe(() => doc.walls?.size ?? 0, 0),
              lightCount: safe(() => doc.lights?.size ?? 0, 0),
              tokens: tokens.map((t) => ({
                id: t.id ?? t._id ?? null,
                name: t.name ?? "",
                actorId: t.actorId ?? null,
                actorLink: Boolean(t.actorLink),
                x: t.x ?? null,
                y: t.y ?? null,
                hidden: Boolean(t.hidden),
                textureSrc: t.texture?.src ?? null,
              })),
            };
          } else if (key === "combats") {
            const combatants = safe(() => [...(doc.combatants?.contents ?? doc.combatants ?? [])], []);
            row.runtimeDerived = {
              active: Boolean(safe(() => doc.active, false)),
              started: Boolean(safe(() => doc.started, false)),
              round: safe(() => doc.round ?? 0, 0),
              turn: safe(() => doc.turn ?? null, null),
              combatants: combatants.map((c) => ({
                id: c.id ?? c._id ?? null,
                name: c.name ?? "",
                actorId: c.actorId ?? null,
                tokenId: c.tokenId ?? null,
                initiative: c.initiative ?? null,
                hidden: Boolean(c.hidden),
              })),
            };
          } else {
            // tables / playlists / folders: concise summary.
            row.runtimeDerived = {
              entryCount: safe(() => (doc.results?.size ?? doc.results?.length ?? doc.sounds?.size ?? doc.sounds?.length ?? doc.contents?.size ?? 0), 0),
              folderId: safe(() => (doc.folder ? (doc.folder.id ?? doc.folder) : null), null),
              sort: safe(() => doc.sort ?? null, null),
              color: safe(() => doc.color ?? null, null),
            };
          }
          rows.push(row);
        } catch { /* skip malformed document, never break the snapshot */ }
      }
      collections[key] = rows;
    }

    // Packs: index every pack cheaply; call getIndex() ONLY for world packs.
    const packs = [];
    const packDocs = safe(() => [...(g.packs?.contents ?? g.packs ?? [])], []);
    for (const pack of packDocs) {
      try {
        const packageType = safe(() => pack.metadata?.packageType ?? pack.packageType ?? null, null);
        const row = {
          collection: safe(() => pack.collection ?? pack.metadata?.id ?? "unknown", "unknown"),
          label: safe(() => pack.metadata?.label ?? pack.title ?? pack.label ?? null, null),
          documentName: safe(() => pack.metadata?.documentName ?? pack.documentName ?? null, null),
          packageType,
          packageName: safe(() => pack.metadata?.packageName ?? null, null),
          visible: Boolean(safe(() => pack.visible, false)),
          locked: Boolean(safe(() => pack.locked, false)),
          ownership: safe(() => pack.ownership ?? null, null),
          indexSize: safe(() => pack.index?.size ?? null, null),
          indexEntries: [],
        };
        if (packageType === "world") {
          try {
            const index = await pack.getIndex();
            const entries = [...(index?.values?.() ?? index?.contents ?? index ?? [])];
            row.indexEntries = entries.map((e) => ({
              _id: e._id ?? e.id ?? null,
              name: e.name ?? null,
              type: e.type ?? null,
              uuid: e.uuid ?? null,
              img: e.img ?? null,
            }));
            row.indexSize = row.indexEntries.length;
          } catch { /* best effort index probe */ }
        }
        packs.push(row);
      } catch { /* skip malformed pack */ }
    }

    // Builder / compendium source configuration (best-effort probe).
    const builderSources = {
      worldSettings: safe(() => {
        const entries = [...(g.settings?.storage?.get?.("world")?.entries?.() ?? [])];
        return entries
          .filter(([key]) => /builder|compendium|source|arcane/i.test(String(key)))
          .map(([key, value]) => ({ key: String(key), value: jsonClone(value) }))
          .slice(0, 100);
      }, []),
      sourceBooks: safe(() => jsonClone(globalThis.CONFIG?.DND5E?.sourceBooks ?? null), null),
    };

    return {
      available: true,
      pageKind: "world",
      url,
      capturedAt,
      world: {
        id: safe(() => g.world?.id ?? null, null),
        title: safe(() => g.world?.title ?? null, null),
        systemId: safe(() => g.system?.id ?? null, null),
        systemVersion: safe(() => g.system?.version ?? null, null),
        isGM: Boolean(safe(() => g.user?.isGM, false)),
      },
      collections,
      packs,
      builderSources,
    };
  })()`;
}

const EMPTY_WORLD_SNAPSHOT = (url = null, pageKind = "non-world") => ({
  available: false,
  pageKind,
  url,
  capturedAt: new Date().toISOString(),
  collections: {},
  packs: [],
  builderSources: null,
});

function pageKindForUrl(url) {
  try {
    const pathname = new URL(String(url)).pathname;
    if (/lobby(?:\.html)?$/i.test(pathname)) return "lobby";
  } catch { /* not a URL */ }
  return "non-world";
}

/**
 * Capture a full ground-truth world snapshot from `cdp` (the shared page-target
 * facade: `{ evaluate(...) }`). Never throws: a null `cdp`, a closed target, a
 * non-Foundry page, an ArcaneMap lobby or a page whose `game.ready` is false
 * all return a safe `available: false` snapshot.
 *
 * @param {{ evaluate?: (expression: string, options?: any) => Promise<any> } | null} cdp
 * @param {{ timeoutMs?: number }} [options]
 */
export async function captureWorldSnapshot(cdp, { timeoutMs = DEFAULT_WORLD_TIMEOUT_MS } = {}) {
  if (!cdp || typeof cdp.evaluate !== "function") return EMPTY_WORLD_SNAPSHOT();
  const url = typeof cdp.url === "string" ? cdp.url : null;
  try {
    const result = await cdp.evaluate(pageWorldSnapshotScript(), { timeoutMs });
    if (!result || typeof result !== "object" || typeof result.pageKind !== "string") {
      return EMPTY_WORLD_SNAPSHOT(url, pageKindForUrl(url));
    }
    return {
      available: result.available === true,
      pageKind: result.pageKind,
      url: result.url ?? url,
      capturedAt: result.capturedAt ?? new Date().toISOString(),
      ...(result.world ? { world: result.world } : {}),
      collections: result.collections && typeof result.collections === "object" ? result.collections : {},
      packs: Array.isArray(result.packs) ? result.packs : [],
      builderSources: result.builderSources ?? null,
      ...(result.lobby ? { lobby: result.lobby } : {}),
    };
  } catch (error) {
    // A dying/closed page or missing global must never break a trial.
    return {
      ...EMPTY_WORLD_SNAPSHOT(url, pageKindForUrl(url ?? (typeof cdp?.url === "string" ? cdp.url : null))),
      error: redactSecrets(error?.message ?? String(error)),
    };
  }
}

// ---------------------------------------------------------------------------
// World snapshot diff (pure, deterministic)
// ---------------------------------------------------------------------------

function indexWorldRows(rows) {
  const map = new Map();
  for (const row of rows ?? []) {
    if (!row || row.id == null) continue;
    map.set(String(row.id), row);
  }
  return map;
}

// Hash of a doc's rawSource with volatile `_stats` stripped. Always computed
// locally (not trusting the page-provided `canonicalHash`) so untouched docs
// compare equal regardless of which page-side hash implementation produced it.
function pageStableHash(rawSource) {
  return hashValue(stripVolatileStats(rawSource ?? null));
}

/**
 * Compare two snapshots produced by `captureWorldSnapshot`.
 * Pure and deterministic: returns per-collection added/modified/deleted plus a
 * flat `summary` for humans and Smart Judges to scan at a glance.
 */
export function diffWorldSnapshots(before, after) {
  const beforeSnap = before && typeof before === "object" ? before : EMPTY_WORLD_SNAPSHOT();
  const afterSnap = after && typeof after === "object" ? after : EMPTY_WORLD_SNAPSHOT();
  const beforeCollections = beforeSnap.collections ?? {};
  const afterCollections = afterSnap.collections ?? {};
  const collectionKeys = [...new Set([...WORLD_COLLECTIONS, ...Object.keys(beforeCollections), ...Object.keys(afterCollections)])];

  const collections = {};
  const summary = { collections: {}, totalAdded: 0, totalModified: 0, totalDeleted: 0 };

  for (const key of collectionKeys) {
    const beforeMap = indexWorldRows(beforeCollections[key]);
    const afterMap = indexWorldRows(afterCollections[key]);
    const added = [];
    const modified = [];
    const deleted = [];

    for (const [id, row] of afterMap.entries()) {
      const prev = beforeMap.get(id);
      if (!prev) {
        added.push({
          id: row.id,
          name: row.name,
          type: row.type,
          rawSource: row.rawSource ?? null,
          runtimeDerived: row.runtimeDerived ?? {},
          canonicalHash: row.canonicalHash ?? null,
        });
        continue;
      }
      const beforeHash = pageStableHash(prev.rawSource ?? null);
      const afterHash = pageStableHash(row.rawSource ?? null);
      const sameDerived = stableStringify(prev.runtimeDerived ?? {}) === stableStringify(row.runtimeDerived ?? {});
      if (beforeHash === afterHash && sameDerived) continue;
      modified.push({
        id: row.id,
        name: row.name,
        type: row.type,
        beforeRawSource: prev.rawSource ?? null,
        afterRawSource: row.rawSource ?? null,
        beforeRuntimeDerived: prev.runtimeDerived ?? {},
        afterRuntimeDerived: row.runtimeDerived ?? {},
        changedTopKeys: changedTopKeys(stripVolatileStats(prev.rawSource ?? {}), stripVolatileStats(row.rawSource ?? {})),
      });
    }

    for (const [id, row] of beforeMap.entries()) {
      if (!afterMap.has(id)) deleted.push({ id: row.id, name: row.name, type: row.type });
    }

    collections[key] = { added, modified, deleted };
    summary.collections[key] = { added: added.length, modified: modified.length, deleted: deleted.length };
    summary.totalAdded += added.length;
    summary.totalModified += modified.length;
    summary.totalDeleted += deleted.length;
  }

  // Packs: world packs + world pack index entry diffs (keyed by `collection`).
  const indexPacks = (packs) => {
    const map = new Map();
    for (const pack of packs ?? []) {
      const key = String(pack?.collection ?? pack?.label ?? "");
      if (key) map.set(key, pack);
    }
    return map;
  };
  const beforePacks = indexPacks(beforeSnap.packs);
  const afterPacks = indexPacks(afterSnap.packs);
  const normalizePack = (pack) => ({
    collection: pack.collection ?? "unknown",
    label: pack.label ?? null,
    documentName: pack.documentName ?? null,
    packageType: pack.packageType ?? null,
    packageName: pack.packageName ?? null,
    visible: Boolean(pack.visible),
    locked: Boolean(pack.locked),
    ownership: pack.ownership ?? null,
    indexSize: pack.indexSize ?? null,
    indexEntries: Array.isArray(pack.indexEntries) ? pack.indexEntries : [],
  });
  const packEntriesByCollection = (pack) => {
    const map = new Map();
    for (const entry of Array.isArray(pack?.indexEntries) ? pack.indexEntries : []) {
      const id = String(entry?._id ?? entry?.id ?? "");
      if (id) map.set(id, entry);
    }
    return map;
  };
  const packs = { added: [], modified: [], deleted: [], indexEntries: { added: [], modified: [], deleted: [] } };
  for (const [collection, pack] of afterPacks.entries()) {
    const prev = beforePacks.get(collection);
    if (!prev) {
      packs.added.push(normalizePack(pack));
      continue;
    }
    const prevPack = normalizePack(prev);
    const nextPack = normalizePack(pack);
    const prevEntries = packEntriesByCollection(prev);
    const nextEntries = packEntriesByCollection(pack);
    const entryAdded = [];
    const entryModified = [];
    const entryDeleted = [];
    for (const [id, entry] of nextEntries.entries()) {
      const old = prevEntries.get(id);
      if (!old) entryAdded.push(entry);
      else if (stableStringify(old) !== stableStringify(entry)) {
        entryModified.push({ id, collection, before: old, after: entry, changedKeys: changedTopKeys(old, entry) });
      }
    }
    for (const [id, entry] of prevEntries.entries()) {
      if (!nextEntries.has(id)) entryDeleted.push({ id, collection, entry });
    }
    if (entryAdded.length) packs.indexEntries.added.push({ collection, entries: entryAdded });
    if (entryModified.length) packs.indexEntries.modified.push({ collection, entries: entryModified });
    if (entryDeleted.length) packs.indexEntries.deleted.push({ collection, entries: entryDeleted });
    const metaBefore = { ...prevPack, indexEntries: undefined };
    const metaAfter = { ...nextPack, indexEntries: undefined };
    if (stableStringify(metaBefore) !== stableStringify(metaAfter) || entryAdded.length || entryModified.length || entryDeleted.length) {
      packs.modified.push({
        collection,
        before: metaBefore,
        after: metaAfter,
        changedKeys: changedTopKeys(metaBefore, metaAfter),
        indexEntriesAdded: entryAdded.length,
        indexEntriesModified: entryModified.length,
        indexEntriesDeleted: entryDeleted.length,
      });
    }
  }
  for (const [collection, pack] of beforePacks.entries()) {
    if (!afterPacks.has(collection)) packs.deleted.push(normalizePack(pack));
  }
  summary.packs = {
    added: packs.added.length,
    modified: packs.modified.length,
    deleted: packs.deleted.length,
    indexEntriesAdded: packs.indexEntries.added.reduce((total, row) => total + row.entries.length, 0),
    indexEntriesModified: packs.indexEntries.modified.reduce((total, row) => total + row.entries.length, 0),
    indexEntriesDeleted: packs.indexEntries.deleted.reduce((total, row) => total + row.entries.length, 0),
  };

  // Builder / compendium source configuration.
  const builderBefore = beforeSnap.builderSources ?? null;
  const builderAfter = afterSnap.builderSources ?? null;
  const builderChanged = stableStringify(builderBefore) !== stableStringify(builderAfter);
  const builderSources = {
    changed: builderChanged,
    ...(builderChanged ? { before: builderBefore, after: builderAfter } : {}),
  };

  return {
    schema: EVIDENCE_DIFF_SCHEMA,
    before: { available: Boolean(beforeSnap.available), pageKind: beforeSnap.pageKind ?? null, url: beforeSnap.url ?? null, capturedAt: beforeSnap.capturedAt ?? null },
    after: { available: Boolean(afterSnap.available), pageKind: afterSnap.pageKind ?? null, url: afterSnap.url ?? null, capturedAt: afterSnap.capturedAt ?? null },
    collections,
    packs,
    builderSources,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Filesystem snapshot + diff
// ---------------------------------------------------------------------------

function normalizeRoots(roots) {
  const list = Array.isArray(roots) ? roots : (roots ? [roots] : []);
  return list
    .map((entry, index) => {
      if (typeof entry === "string") return { label: `root${index}`, dir: path.resolve(entry) };
      if (entry && typeof entry === "object" && typeof entry.dir === "string" && entry.dir.trim()) {
        return { label: String(entry.label ?? `root${index}`), dir: path.resolve(entry.dir) };
      }
      return null;
    })
    .filter(Boolean);
}

function isPreviewFile(relativePath, size, maxInlineBytes) {
  const base = path.basename(relativePath).toLowerCase();
  if (PREVIEW_BASENAMES.has(base)) return true;
  const ext = path.extname(base);
  if (!PREVIEW_EXTENSIONS.has(ext)) return false;
  return size <= maxInlineBytes;
}

function readInlinePreview(fullPath, relativePath, size, maxInlineBytes) {
  if (!isPreviewFile(relativePath, size, maxInlineBytes)) return undefined;
  try {
    const buffer = fs.readFileSync(fullPath);
    const truncated = buffer.length > maxInlineBytes;
    const text = buffer.subarray(0, maxInlineBytes).toString("utf8");
    return { text: redactSecrets(truncated ? `${text}\n…[truncated ${buffer.length - maxInlineBytes} bytes]` : text), truncated, bytes: buffer.length };
  } catch {
    return undefined;
  }
}

/**
 * Walk a set of roots and produce a deterministic snapshot of every file, dir
 * and symlink/junction beneath them. Non-existent roots are recorded cleanly
 * with `exists: false` (a task may create `Data/worlds/new-world` mid-run).
 *
 * @param {Array<{ label: string, dir: string } | string>} roots
 * @param {{ maxInlineBytes?: number }} [options]
 */
export function captureFilesystemSnapshot(roots = [], { maxInlineBytes = DEFAULT_MAX_INLINE_BYTES } = {}) {
  const normalizedRoots = normalizeRoots(roots);
  const out = { capturedAt: new Date().toISOString(), roots: [] };
  for (const root of normalizedRoots) {
    let stat = null;
    try { stat = fs.lstatSync(root.dir); } catch { stat = null; }
    if (!stat) {
      out.roots.push({ label: root.label, dir: root.dir, exists: false, entries: [] });
      continue;
    }
    const entries = [];
    let truncated = false;
    const walk = (absDir, relDir, depth) => {
      if (depth > MAX_WALK_DEPTH || entries.length >= MAX_WALK_ENTRIES) { truncated = true; return; }
      let names;
      try { names = fs.readdirSync(absDir).sort((a, b) => a.localeCompare(b)); } catch { return; }
      for (const name of names) {
        if (!name || SKIP_DIR_NAMES.has(name) || SKIP_EVIDENCE_FILES.has(name)) continue;
        const abs = path.join(absDir, name);
        const rel = relDir ? `${relDir}/${name}` : name;
        let entryStat;
        try { entryStat = fs.lstatSync(abs); } catch { continue; }
        if (entryStat.isSymbolicLink()) {
          let target = null;
          try { target = fs.readlinkSync(abs); } catch { target = null; }
          let resolvedTarget = null;
          try { resolvedTarget = fs.realpathSync(abs); } catch { resolvedTarget = null; }
          entries.push({ path: rel, kind: "symlink", size: 0, sha256: hashValue(target ?? ""), symlinkTarget: target, symlinkResolved: resolvedTarget });
          continue;
        }
        if (entryStat.isDirectory()) {
          entries.push({ path: rel, kind: "dir", size: 0, sha256: null });
          walk(abs, rel, depth + 1);
          continue;
        }
        if (!entryStat.isFile()) continue;
        let sha256 = null;
        if (entryStat.size <= MAX_HASH_FILE_BYTES) {
          try { sha256 = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex"); }
          catch { sha256 = null; }
        } else {
          sha256 = `size-only:${entryStat.size}`;
        }
        const entry = { path: rel, kind: "file", size: entryStat.size, sha256 };
        const preview = readInlinePreview(abs, rel, entryStat.size, maxInlineBytes);
        if (preview) entry.inlinePreview = preview;
        entries.push(entry);
        if (entries.length >= MAX_WALK_ENTRIES) { truncated = true; return; }
      }
    };
    if (stat.isSymbolicLink()) {
      let target = null;
      try { target = fs.readlinkSync(root.dir); } catch { target = null; }
      entries.push({ path: ".", kind: "symlink", size: 0, sha256: hashValue(target ?? ""), symlinkTarget: target });
    } else if (stat.isFile()) {
      let sha256 = null;
      try { sha256 = stat.size <= MAX_HASH_FILE_BYTES ? crypto.createHash("sha256").update(fs.readFileSync(root.dir)).digest("hex") : `size-only:${stat.size}`; } catch { sha256 = null; }
      entries.push({ path: ".", kind: "file", size: stat.size, sha256 });
    } else {
      walk(root.dir, "", 0);
    }
    out.roots.push({ label: root.label, dir: root.dir, exists: true, entries, ...(truncated ? { truncated: true } : {}) });
  }
  return out;
}

/**
 * Compare two filesystem snapshots. Returns per-root added/modified/deleted
 * entries (with `inlinePreview` preserved on added/modified files).
 */
export function diffFilesystemSnapshots(beforeFs, afterFs) {
  const beforeRoots = new Map((beforeFs?.roots ?? []).map((root) => [root.label, root]));
  const afterRoots = new Map((afterFs?.roots ?? []).map((root) => [root.label, root]));
  const labels = [...new Set([...beforeRoots.keys(), ...afterRoots.keys()])];
  const roots = {};
  const summary = { roots: {}, totalAdded: 0, totalModified: 0, totalDeleted: 0 };
  for (const label of labels) {
    const beforeRoot = beforeRoots.get(label) ?? { label, dir: null, exists: false, entries: [] };
    const afterRoot = afterRoots.get(label) ?? { label, dir: beforeRoot.dir ?? null, exists: false, entries: [] };
    const beforeEntries = new Map((beforeRoot.entries ?? []).map((entry) => [entry.path, entry]));
    const afterEntries = new Map((afterRoot.entries ?? []).map((entry) => [entry.path, entry]));
    const added = [];
    const modified = [];
    const deleted = [];
    for (const [entryPath, entry] of afterEntries.entries()) {
      const prev = beforeEntries.get(entryPath);
      if (!prev) { added.push(entry); continue; }
      const changed = prev.kind !== entry.kind
        || prev.sha256 !== entry.sha256
        || prev.size !== entry.size
        || (prev.symlinkTarget ?? null) !== (entry.symlinkTarget ?? null);
      if (changed) {
        modified.push({
          path: entryPath,
          kind: entry.kind,
          before: prev,
          after: entry,
          ...(entry.inlinePreview ? { inlinePreview: entry.inlinePreview } : {}),
        });
      }
    }
    for (const [entryPath, entry] of beforeEntries.entries()) {
      if (!afterEntries.has(entryPath)) deleted.push(entry);
    }
    roots[label] = {
      label,
      dir: afterRoot.dir ?? beforeRoot.dir ?? null,
      beforeExists: Boolean(beforeRoot.exists),
      afterExists: Boolean(afterRoot.exists),
      added,
      modified,
      deleted,
    };
    summary.roots[label] = { added: added.length, modified: modified.length, deleted: deleted.length };
    summary.totalAdded += added.length;
    summary.totalModified += modified.length;
    summary.totalDeleted += deleted.length;
  }
  return { schema: EVIDENCE_DIFF_SCHEMA, roots, summary };
}

// ---------------------------------------------------------------------------
// Context envelope + Trial Evidence Bundle
// ---------------------------------------------------------------------------

function summarizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((tool) => {
    if (typeof tool === "string") return { name: tool, description: null };
    if (!tool || typeof tool !== "object") return null;
    const name = tool.name ?? tool.toolName ?? null;
    if (!name) return null;
    return {
      name: String(name),
      description: typeof tool.description === "string" ? tool.description.slice(0, 500) : null,
    };
  }).filter(Boolean);
}

/** Build the per-trial "what the agent was given" context envelope. */
export function buildContextEnvelope({
  runId = null,
  track = "app",
  arm = "candidate",
  sample = 0,
  caseId = null,
  label = null,
  prompt = null,
  category = null,
  tags = [],
  armConfig = null,
  activeTools = [],
  toolDefinitions = null,
  skillsDir = null,
  skillsStaged = null,
  preamble = null,
  thinking = null,
  targetProfile = null,
  targetUrl = null,
  worldId = null,
  model = null,
  commit = null,
  trialDir = null,
  cliBin = null,
  baselineCliBin = null,
  baselineSkillsDir = null,
} = {}) {
  return {
    schema: CONTEXT_ENVELOPE_SCHEMA,
    capturedAt: new Date().toISOString(),
    runId,
    track,
    arm,
    armConfig,
    sample,
    caseId,
    label,
    prompt,
    category,
    tags: Array.isArray(tags) ? [...tags] : [],
    activeTools: Array.isArray(activeTools) ? [...activeTools] : [],
    toolDefinitions: summarizeTools(toolDefinitions),
    skillsDir,
    skillsStaged: Array.isArray(skillsStaged) ? [...skillsStaged] : [],
    preamble,
    thinking,
    targetProfile,
    targetUrl,
    worldId,
    model: model && typeof model === "object" ? { ...model } : model,
    commit,
    trialDir,
    cliBin,
    baselineCliBin,
    baselineSkillsDir,
  };
}

/** Read a JSONL trace, embedding tool calls in full and trimming other events when large. */
export function readTraceEvents(tracePath, { maxBytes = MAX_TRACE_EMBED_BYTES } = {}) {
  if (!tracePath || !fs.existsSync(tracePath)) return { events: [], total: 0, truncated: false, bytes: 0 };
  let raw;
  try { raw = fs.readFileSync(tracePath, "utf8"); } catch { return { events: [], total: 0, truncated: false, bytes: 0 }; }
  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  const events = [];
  for (const line of lines) {
    try { events.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
  }
  const total = events.length;
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes <= maxBytes) return { events: scrubSecrets(events), total, truncated: false, bytes };
  // Preserve every tool_execution_* event plus the tail of the trace.
  const toolEvents = events.filter((event) => /^tool_execution_(start|end)$/.test(String(event?.type ?? "")));
  const otherEvents = events.filter((event) => !/^tool_execution_(start|end)$/.test(String(event?.type ?? "")));
  const tail = otherEvents.slice(-TRACE_TAIL_LIMIT);
  const merged = [...toolEvents, ...tail].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
  return { events: scrubSecrets(merged), total, truncated: true, bytes, kept: merged.length };
}

function safeFilenamePart(value) {
  return String(value ?? "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "trial";
}

/**
 * Persist the full 100% ground-truth Trial Evidence Bundle:
 *   - `<trialDir>/context-envelope.json`
 *   - `<trialDir>/evidence-diff.json`   (worldDiff + fsDiff)
 *   - `<trialDir>/trial-bundle.json`    (self-contained: envelope + diffs + trace + metrics)
 * Every artifact is scrubbed with `redactSecrets`. Returns the bundle object.
 */
export function writeTrialEvidenceBundle({
  trialDir,
  runId = null,
  track = "app",
  arm = "candidate",
  sample = 0,
  caseSpec = null,
  prompt = null,
  contextEnvelope = null,
  tracePath = null,
  runtimeMetrics = null,
  worldDiff = null,
  fsDiff = null,
  screenshotPath = null,
  verified = null,
} = {}) {
  if (typeof trialDir !== "string" || !trialDir.trim()) throw new Error("writeTrialEvidenceBundle requires trialDir");
  const dir = path.resolve(trialDir);
  fs.mkdirSync(dir, { recursive: true });

  const caseSpecOut = caseSpec && typeof caseSpec === "object" ? {
    id: caseSpec.id ?? null,
    description: caseSpec.description ?? "",
    category: caseSpec.category ?? null,
    grading: caseSpec.grading ?? null,
    rubric: Array.isArray(caseSpec.rubric) ? caseSpec.rubric : [],
    tags: Array.isArray(caseSpec.tags) ? caseSpec.tags : [],
  } : null;
  const envelope = scrubSecrets(contextEnvelope ?? buildContextEnvelope({ runId, track, arm, sample, caseId: caseSpec?.id ?? null, prompt }));
  const evidenceDiff = scrubSecrets({
    schema: EVIDENCE_DIFF_SCHEMA,
    capturedAt: new Date().toISOString(),
    world: worldDiff ?? null,
    filesystem: fsDiff ?? null,
    summary: {
      world: worldDiff?.summary ?? null,
      filesystem: fsDiff?.summary ?? null,
    },
  });
  const trace = readTraceEvents(tracePath);
  const bundle = scrubSecrets({
    schema: TRIAL_BUNDLE_SCHEMA,
    createdAt: new Date().toISOString(),
    runId,
    track,
    arm,
    sample,
    caseId: caseSpec?.id ?? null,
    caseSpec: caseSpecOut,
    prompt,
    contextEnvelope: envelope,
    promptText: envelope?.prompt ?? prompt ?? null,
    rubric: caseSpecOut?.rubric ?? [],
    grading: caseSpecOut?.grading ?? (caseSpecOut?.rubric?.length ? "smart-judge" : "deterministic"),
    tracePath: tracePath ?? null,
    traceEvents: trace.events,
    trace: { total: trace.total, truncated: trace.truncated, bytes: trace.bytes, ...(trace.kept != null ? { kept: trace.kept } : {}) },
    runtimeMetrics: runtimeMetrics ?? null,
    worldDiff: worldDiff ?? null,
    fsDiff: fsDiff ?? null,
    screenshotPath: screenshotPath ?? null,
    verified: verified ?? null,
    artifacts: {
      contextEnvelope: path.join(dir, "context-envelope.json"),
      evidenceDiff: path.join(dir, "evidence-diff.json"),
      trialBundle: path.join(dir, "trial-bundle.json"),
      ...(screenshotPath ? { screenshot: screenshotPath } : {}),
    },
  });

  fs.writeFileSync(path.join(dir, "context-envelope.json"), `${JSON.stringify(envelope, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "evidence-diff.json"), `${JSON.stringify(evidenceDiff, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "trial-bundle.json"), `${JSON.stringify(bundle, null, 2)}\n`);
  return bundle;
}

// ---------------------------------------------------------------------------
// Blind evidence bundle (judge-safe anonymized copy)
// ---------------------------------------------------------------------------

const SENSITIVE_BUNDLE_KEYS = new Set([
  "arm", "runId", "commit", "skillsDir", "baselineSkillsDir", "cliBin", "baselineCliBin",
  "armConfig", "skillsStaged", "trialDir", "preamble",
]);
const ARM_MARKERS = ["baseline", "candidate"];
// Matches `baseline` / `candidate` as a standalone word or substring,
// including arm suffixes (`0-create_npc-baseline`), `--arm=candidate`, and
// identifiers like `candidate-skills`.
const ARM_TOKEN_RE = /(?:baseline|candidate)/gi;

function anonymizeString(value, prefixes, blindId) {
  let text = String(value);
  for (const prefix of prefixes) {
    if (!prefix || prefix.length < 3) continue;
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Replace the prefix AND the remainder of the path segment it belongs to
    // (e.g. `C:\repo\skills` and `C:/repo/skills/...`) so no local layout leaks.
    const pattern = new RegExp(`${escaped}(?:[\\\\/][A-Za-z0-9._\\\\/-]*)?`, "g");
    text = text.replace(pattern, "[artifact]");
  }
  text = text.replace(ARM_TOKEN_RE, blindId);
  return text;
}

/**
 * Collect local path prefixes that must be anonymized: explicit path-valued
 * fields (`trialDir`, `skillsDir`, `cliBin`, …), sandbox `roots[].dir`, and
 * the parent "trials" root derived from `trialDir` / `trialBundle`.
 */
function collectPathPrefixes(value) {
  const prefixes = new Set();
  const visit = (item, keyHint = null) => {
    if (typeof item === "string") {
      if (keyHint && /(?:Dir|Path|Bin|File)$/i.test(keyHint) && item.length > 2) {
        prefixes.add(item);
        if (/trialDir/i.test(keyHint)) {
          const parent = path.dirname(item);
          if (parent && parent !== item) prefixes.add(parent);
        }
      }
      return;
    }
    if (Array.isArray(item)) { for (const entry of item) visit(entry); return; }
    if (item && typeof item === "object") {
      for (const [key, entry] of Object.entries(item)) visit(entry, key);
    }
  };
  visit(value);
  // Include directory-style path strings anywhere (e.g. `roots[].dir`).
  const visitDirs = (item) => {
    const visitEntry = (entry, keyHint = null) => {
      if (typeof entry === "string") {
        if (keyHint === "dir" && entry.length >= 3) prefixes.add(entry);
        return;
      }
      if (Array.isArray(entry)) { for (const row of entry) visitEntry(row, keyHint); return; }
      if (entry && typeof entry === "object") {
        for (const [key, row] of Object.entries(entry)) visitEntry(row, key);
      }
    };
    visitEntry(item);
  };
  visitDirs(value);
  // `artifacts` paths sit inside the (already-anonymized) trial dir; their
  // parent is the trials root. Add it too so labels referencing it are hidden.
  const artifacts = value && typeof value === "object" ? value.artifacts : null;
  if (artifacts && typeof artifacts === "object") {
    for (const entry of Object.values(artifacts)) {
      if (typeof entry !== "string") continue;
      const dir = path.dirname(entry);
      if (dir && dir !== entry) prefixes.add(dir);
    }
  }
  return [...prefixes].filter((prefix) => prefix.length >= 3).sort((a, b) => b.length - a.length);
}

function deepAnonymize(value, { prefixes, blindId, sensitiveKeys = SENSITIVE_BUNDLE_KEYS, rootSensitiveKeys = SENSITIVE_BUNDLE_KEYS }) {
  const roots = rootSensitiveKeys;
  const nested = sensitiveKeys;
  const walk = (item, sensitive) => {
    if (typeof item === "string") return anonymizeString(item, prefixes, blindId);
    if (Array.isArray(item)) return item.map((entry) => walk(entry, nested));
    if (item && typeof item === "object") {
      const out = {};
      for (const [key, entry] of Object.entries(item)) {
        if (sensitive.has(key)) continue;
        // An arm-list (e.g. `["baseline", "candidate"]`) leaks the A/B layout.
        if (Array.isArray(entry) && entry.every((row) => typeof row === "string")
          && ARM_MARKERS.some((marker) => entry.some((row) => new RegExp(marker, "i").test(row)))) {
          continue;
        }
        out[key] = walk(entry, nested);
      }
      return out;
    }
    return item;
  };
  return walk(value, roots);
}

const NESTED_SENSITIVE_BUNDLE_KEYS = new Set([
  "arm", "runId", "commit", "skillsDir", "baselineSkillsDir", "cliBin", "baselineCliBin",
  "armConfig", "skillsStaged", "trialDir", "preamble", "tracePath", "screenshotPath",
]);

/**
 * Return a deep-cloned, anonymized copy of a trial bundle safe to hand to an
 * offline Smart Judge: `arm`, `runId`, `commit`, `skillsDir`, `baselineSkillsDir`,
 * `cliBin`, `baselineCliBin` and local path prefixes are stripped, and any
 * `baseline` / `candidate` markers are replaced with `blindId`.
 */
export function toBlindEvidenceBundle(bundle, {
  blindId = "run-anonymous",
  extraSensitiveKeys = [],
} = {}) {
  if (!bundle || typeof bundle !== "object") throw new Error("toBlindEvidenceBundle requires a bundle object");
  const clone = safeJsonClone(bundle);
  const prefixes = collectPathPrefixes(clone);
  const rootSensitive = new Set([...SENSITIVE_BUNDLE_KEYS, ...extraSensitiveKeys]);
  const nestedSensitive = new Set([...NESTED_SENSITIVE_BUNDLE_KEYS, ...extraSensitiveKeys]);
  const blind = deepAnonymize(clone, { prefixes, blindId, rootSensitiveKeys: rootSensitive, sensitiveKeys: nestedSensitive });
  blind.blindId = blindId;
  blind.blinded = true;
  blind.schema = TRIAL_BUNDLE_SCHEMA;
  delete blind.arm;
  delete blind.runId;
  delete blind.commit;
  return blind;
}

export default {
  TRIAL_BUNDLE_SCHEMA,
  CONTEXT_ENVELOPE_SCHEMA,
  EVIDENCE_DIFF_SCHEMA,
  WORLD_COLLECTIONS,
  captureWorldSnapshot,
  diffWorldSnapshots,
  captureFilesystemSnapshot,
  diffFilesystemSnapshots,
  buildContextEnvelope,
  readTraceEvents,
  writeTrialEvidenceBundle,
  toBlindEvidenceBundle,
  stableStringify,
  hashValue,
  stripVolatileStats,
  scrubSecrets,
};
