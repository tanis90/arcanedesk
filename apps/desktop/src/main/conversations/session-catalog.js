import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isPathInside, readSessionMode, sessionDirForMode, sessionDirs, validateUnifiedSessionEntries } from "../session-mode.js";

const SESSION_ID_PATTERN = /^[\w-]{1,128}$/;

/**
 * @typedef {{
 *   id: string,
 *   path: string,
 *   cwd: string | undefined,
 *   name: string,
 *   firstMessage: string,
 *   firstMessageI18n: string | null,
 *   modified: number,
 *   messageCount: number,
 *   sourceMode?: string,
 *   directory?: string,
 * }} StoredSessionRow
 * @typedef {{
 *   code: string,
 *   path: string,
 *   message: string,
 *   id?: string,
 *   paths?: string[],
 *   directory?: string,
 * }} CatalogError
 */

/**
 * @param {string} contents
 * @returns {any[]}
 */
function parseEntries(contents) {
  return contents.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
}

/**
 * @param {any[]} messages
 * @returns {string}
 */
function firstUserText(messages) {
  const first = messages.find(message => message.role === "user");
  return typeof first?.content === "string" ? first.content
    : (first?.content ?? []).filter(part => part.type === "text").map(part => part.text).join(" ");
}

/**
 * @param {{
 *   id: string,
 *   file: string,
 *   entries: any[],
 *   cwd?: string,
 *   sourceMode?: string,
 *   directory?: string,
 *   modified?: number,
 * }} args
 * @returns {Promise<StoredSessionRow>}
 */
async function buildRow({ id, file, entries, cwd, sourceMode, directory, modified }) {
  const messages = entries.filter(entry => entry.type === "message").map(entry => entry.message);
  const info = entries.filter(entry => entry.type === "session_info").at(-1);
  const mtime = modified ?? (await stat(file)).mtimeMs;
  /** @type {StoredSessionRow} */
  const row = {
    id,
    path: file,
    cwd,
    name: info?.name ?? "",
    firstMessage: firstUserText(messages).replace(/\s+/g, " ").trim().slice(0, 60),
    firstMessageI18n: messages.length ? null : "sessions.unsaved",
    modified: mtime,
    messageCount: messages.length,
  };
  if (sourceMode) row.sourceMode = sourceMode;
  if (directory) row.directory = directory;
  return row;
}

/**
 * Legacy single-directory strict discovery (kept for old callers).
 * @param {string} agentDir
 * @param {"prep" | "combat"} mode
 * @returns {Promise<StoredSessionRow[]>}
 */
export async function listStoredSessions(agentDir, mode) {
  const directory = sessionDirForMode(agentDir, mode);
  let names;
  try { names = await readdir(directory); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  /** @type {StoredSessionRow[]} */
  const rows = [];
  for (const name of names.filter(name => name.endsWith(".jsonl"))) {
    const file = path.join(directory, name);
    if (!isPathInside(directory, file)) throw new Error("Session file points outside its mode directory");
    const contents = await readFile(file, "utf8");
    const entries = parseEntries(contents);
    const header = entries[0];
    if (header?.type !== "session" || typeof header.id !== "string" || !SESSION_ID_PATTERN.test(header.id)) {
      throw new Error(`Invalid session header: ${name}`);
    }
    if (readSessionMode({ getEntries: () => entries }) !== mode) throw new Error(`Invalid session mode: ${name}`);
    rows.push(await buildRow({ id: header.id, file, entries, cwd: header.cwd, sourceMode: mode }));
  }
  return rows.sort((a, b) => b.modified - a.modified);
}

/**
 * Unified inventory across both trusted directories. Invalid or duplicate files
 * are quarantined into explicit errors instead of silently overwriting a row.
 * @param {string} agentDir
 * @returns {Promise<{sessions: StoredSessionRow[], errors: CatalogError[]}>}
 */
export async function listUnifiedStoredSessions(agentDir) {
  const dirs = sessionDirs(agentDir);
  /** @type {CatalogError[]} */
  const errors = [];
  /** @type {StoredSessionRow[]} */
  const scanned = [];
  for (const [directory, dirPath] of [["prep", dirs.prep], ["combat", dirs.combat]]) {
    let names;
    try { names = await readdir(dirPath); }
    catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const name of names.filter(name => name.endsWith(".jsonl")).sort()) {
      const file = path.join(dirPath, name);
      if (!isPathInside(dirPath, file)) {
        errors.push({ code: "SESSION_PATH_OUTSIDE_UNIFIED_DIR", path: file, message: "Session file points outside its trusted directory" });
        continue;
      }
      let headerId;
      try {
        const contents = await readFile(file, "utf8");
        const entries = parseEntries(contents);
        const header = entries[0];
        if (header?.type === "session" && typeof header.id === "string" && SESSION_ID_PATTERN.test(header.id)) headerId = header.id;
        const validated = validateUnifiedSessionEntries({ agentDir, sessionPath: file, entries });
        const row = await buildRow({
          id: validated.header.id,
          file,
          entries,
          cwd: validated.header.cwd,
          sourceMode: validated.sourceMode,
          directory: validated.directory,
        });
        scanned.push(row);
      } catch (error) {
        errors.push({
          code: error?.code && typeof error.code === "string" && !/^E[A-Z]+$/.test(error.code) ? error.code : "SESSION_INVALID",
          path: file,
          ...(headerId ? { id: headerId } : {}),
          directory,
          message: error?.message ?? String(error),
        });
      }
    }
  }

  /** @type {Map<string, StoredSessionRow[]>} */
  const groups = new Map();
  for (const row of scanned) {
    if (!groups.has(row.id)) groups.set(row.id, []);
    groups.get(row.id).push(row);
  }
  /** @type {StoredSessionRow[]} */
  const sessions = [];
  for (const group of groups.values()) {
    if (group.length === 1) { sessions.push(group[0]); continue; }
    const paths = group.map(row => row.path);
    for (const row of group) {
      errors.push({
        code: "SESSION_ID_DUPLICATE",
        id: row.id,
        path: row.path,
        paths,
        directory: row.directory,
        message: `Duplicate session id: ${row.id}`,
      });
    }
  }
  return {
    sessions: sessions.sort((a, b) => b.modified - a.modified),
    errors,
  };
}

/** Unified listOwned enumeration helper for AgentHost integration. */
export const listOwnedSessionInfos = listUnifiedStoredSessions;
