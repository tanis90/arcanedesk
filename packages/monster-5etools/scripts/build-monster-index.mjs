#!/usr/bin/env node

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = resolve(__dirname, "../data/monster-index.json");

const PRIMARY_ORIGIN = "https://5e.kiwee.top";
const FALLBACK_ORIGIN = "https://cdn.jsdelivr.net/gh/5etools-mirror-3/5etools-src@main";

const TARGET_BOOKS = [
  "MM",
  "XMM",
  "MPMM",
  "VGM",
  "MTF",
  "FTD",
  "BGG",
  "CoS",
  "BGDIA",
  "IDRotF",
  "LMoP",
  "ToA",
  "SKT",
  "OotA",
  "WDMM",
  "WDH",
  "GoS",
  "ERLW",
  "EGW",
  "VRGR",
  "MotM",
  "PHB",
  "XPHB",
];

function slugify(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function hasCjk(value) {
  return /[\u3400-\u9fff]/.test(String(value ?? ""));
}

function extractCr(cr) {
  if (cr == null) return "";
  if (typeof cr === "string" || typeof cr === "number") return String(cr);
  if (typeof cr === "object" && cr.cr != null) return String(cr.cr);
  return "";
}

function extractType(type) {
  if (!type) return "";
  if (typeof type === "string") return type.toLowerCase();
  if (typeof type === "object") {
    if (typeof type.type === "string") return type.type.toLowerCase();
    if (typeof type.type === "object" && Array.isArray(type.type.choose)) {
      return String(type.type.choose[0] ?? "").toLowerCase();
    }
  }
  return "";
}

function extractSize(size) {
  if (!size) return "";
  if (typeof size === "string") return size.toUpperCase();
  if (Array.isArray(size) && size.length > 0) return String(size[0]).toUpperCase();
  return "";
}

async function fetchJson(url, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": "arcanedesk-monster-index-builder/0.1" },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  let origin = PRIMARY_ORIGIN;
  let indexJson;
  try {
    indexJson = await fetchJson(`${PRIMARY_ORIGIN}/data/bestiary/index.json`);
  } catch (err) {
    console.warn(`Primary mirror failed (${err.message}), trying fallback...`);
    origin = FALLBACK_ORIGIN;
    indexJson = await fetchJson(`${FALLBACK_ORIGIN}/data/bestiary/index.json`);
  }

  // Case-insensitive lookup map of source code -> filename
  const indexLookup = new Map();
  for (const [src, file] of Object.entries(indexJson)) {
    indexLookup.set(src.toLowerCase(), { src, file });
  }

  const rawByKey = new Map();
  const orderedEntries = [];
  const loadedBooks = [];

  for (const book of TARGET_BOOKS) {
    const hit = indexLookup.get(book.toLowerCase());
    if (!hit) {
      console.log(`Skipping missing book: ${book}`);
      continue;
    }
    try {
      const data = await fetchJson(`${origin}/data/bestiary/${hit.file}`);
      const monsters = Array.isArray(data?.monster) ? data.monster : [];
      loadedBooks.push(`${hit.src}(${monsters.length})`);
      for (const m of monsters) {
        const en = String(m.ENG_name ?? m.name ?? "").trim();
        if (!en) continue;
        const source = String(m.source ?? hit.src).trim();
        const key = `${en.toLowerCase()}|${source.toLowerCase()}`;
        rawByKey.set(key, m);
      }
    } catch (err) {
      console.warn(`Failed to fetch ${hit.src} (${hit.file}): ${err.message}`);
    }
  }

  // Resolve lightweight metadata for _copy entries from loaded books
  function resolveMetaField(m, field, depth = 0) {
    if (!m || depth > 5) return undefined;
    if (m[field] !== undefined) return m[field];
    if (m._copy && m._copy.name && m._copy.source) {
      const parentKey = `${String(m._copy.name).toLowerCase()}|${String(m._copy.source).toLowerCase()}`;
      const parent = rawByKey.get(parentKey);
      if (parent) return resolveMetaField(parent, field, depth + 1);
    }
    return undefined;
  }

  const seenIds = new Set();
  for (const m of rawByKey.values()) {
    const en = String(m.ENG_name ?? m.name ?? "").trim();
    const rawName = String(m.name ?? "").trim();
    const zh = hasCjk(rawName) ? rawName : "";
    const s = String(m.source ?? "").trim();
    if (!en || !s) continue;

    let baseId = `${slugify(en)}:${s.toLowerCase()}`;
    let id = baseId;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    seenIds.add(id);

    const cr = extractCr(resolveMetaField(m, "cr"));
    const t = extractType(resolveMetaField(m, "type"));
    const sz = extractSize(resolveMetaField(m, "size"));

    const entry = { id, en, s };
    if (zh) entry.zh = zh;
    if (cr) entry.cr = cr;
    if (t) entry.t = t;
    if (sz) entry.sz = sz;
    orderedEntries.push(entry);
  }

  orderedEntries.sort((a, b) => a.en.localeCompare(b.en) || a.s.localeCompare(b.s));

  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  const payload = JSON.stringify(orderedEntries);
  writeFileSync(OUTPUT_PATH, payload, "utf8");

  console.log(`Origin: ${origin}`);
  console.log(`Loaded books (${loadedBooks.length}): ${loadedBooks.join(", ")}`);
  console.log(`Wrote ${orderedEntries.length} monsters (${payload.length} bytes) to ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
