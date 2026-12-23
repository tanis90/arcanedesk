// Arcane 会话模式直接落在 Pi 原生存储中：
// 1. prep / combat 两个原生 sessionDir 都是受信历史来源，新会话与分叉统一写入 prep；
// 2. 每个 JSONL 带一个不进入 LLM 上下文的 custom entry，移动/导入时仍可自证来源。
// 不再维护 path -> mode 的外部 sidecar。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export const ARCANE_SESSION_MARKER = "arcane.session";
export const ARCANE_SESSION_SCHEMA_VERSION = 1;
export const UNIFIED_PROFILE_MODE = "prep";

/**
 * @typedef {"prep" | "combat"} SessionMode
 * @typedef {{
 *   sourceMode: SessionMode,
 *   mode: SessionMode,
 *   directory: SessionMode,
 *   path: string,
 *   header: any,
 *   created: boolean,
 * }} UnifiedClaimResult
 */

export class SessionModeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SessionModeError";
    this.code = code;
  }
}

export function assertSessionMode(mode) {
  if (mode !== "combat" && mode !== "prep") {
    throw new SessionModeError("INVALID_SESSION_MODE", `无效的会话模式:${mode}`);
  }
  return mode;
}

/**
 * 使用 Pi agentDir 下的两个直接子目录。Pi 的 listAll() 会扫描 sessions 的直接
 * 子目录，因此这种布局既隔离模式，也不让会话从 Pi 自己的全局列表中消失。
 * @param {string} agentDir
 * @param {"prep" | "combat"} mode
 * @returns {string}
 */
export function sessionDirForMode(agentDir, mode) {
  return path.join(path.resolve(agentDir), "sessions", `arcane-desktop-${assertSessionMode(mode)}`);
}

/**
 * 统一库存的两个受信目录。
 * @param {string} agentDir
 * @returns {{prep: string, combat: string}}
 */
export function sessionDirs(agentDir) {
  return {
    prep: sessionDirForMode(agentDir, "prep"),
    combat: sessionDirForMode(agentDir, "combat"),
  };
}

function canonicalPath(input) {
  const resolved = path.resolve(String(input ?? ""));
  try {
    return realpathSync.native(resolved);
  } catch {
    // 路径不存在（如待创建的会话文件）：逐级向上找现存祖先 realpath 后拼回，
    // 保证与「现存目录」比较时双方规范一致——否则 macOS /var symlink、
    // Windows 8.3 短名会把目录内的新文件误判为目录外（2026-09-11 CI 事故）。
    const trailing = [];
    let ancestor = resolved;
    while (true) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return resolved;
      trailing.unshift(path.basename(ancestor));
      ancestor = parent;
      try {
        return path.join(realpathSync.native(ancestor), ...trailing);
      } catch { /* 祖先也不存在，继续向上 */ }
    }
  }
}

/** 对已经规范化的路径做纯结构判断；pathApi 让 Win/POSIX 语义可独立验证。 */
export function isDescendantPath(pathApi, root, candidate) {
  const relative = pathApi.relative(root, candidate);
  return Boolean(
    relative &&
    relative !== ".." &&
    !relative.startsWith(`..${pathApi.sep}`) &&
    !pathApi.isAbsolute(relative)
  );
}

/** 候选必须是 root 的后代；兼容盘符、UNC、POSIX 路径和软链接。 */
export function isPathInside(root, candidate) {
  return isDescendantPath(path, canonicalPath(root), canonicalPath(candidate));
}

/**
 * 会话路径属于哪个受信目录；外部路径返回 null。
 * @param {string} agentDir
 * @param {string | null | undefined} sessionPath
 * @returns {"prep" | "combat" | null}
 */
export function sessionDirectoryForPath(agentDir, sessionPath) {
  if (typeof sessionPath !== "string" || !sessionPath) return null;
  const dirs = sessionDirs(agentDir);
  if (isPathInside(dirs.combat, sessionPath)) return "combat";
  if (isPathInside(dirs.prep, sessionPath)) return "prep";
  return null;
}

/**
 * 从 Pi SessionManager 的 custom entries 读取 Arcane 固有模式。
 * @param {any} sessionManager
 * @returns {"prep" | "combat" | null}
 */
export function readSessionMode(sessionManager) {
  const markers = sessionManager
    .getEntries()
    .filter((entry) => entry.type === "custom" && entry.customType === ARCANE_SESSION_MARKER);
  if (markers.length === 0) return null;

  const modes = new Set();
  for (const marker of markers) {
    const data = marker.data;
    const mode = data && typeof data === "object" ? data.mode : undefined;
    const schemaVersion = data && typeof data === "object" ? data.schemaVersion : undefined;
    if ((mode !== "combat" && mode !== "prep") || schemaVersion !== ARCANE_SESSION_SCHEMA_VERSION) {
      throw new SessionModeError("INVALID_SESSION_MARKER", "会话包含无效的 Arcane 模式标记");
    }
    modes.add(mode);
  }
  if (modes.size !== 1) {
    throw new SessionModeError("CONFLICTING_SESSION_MARKERS", "会话包含互相冲突的 Arcane 模式标记");
  }
  return modes.values().next().value;
}

const pathKey = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);

/**
 * @param {string} file
 * @returns {any[]}
 */
function readEntries(file) {
  const contents = readFileSync(file, "utf8");
  return contents.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
}

/**
 * 判断 prep 目录里的 combat marker 是否来自历史 combat 分叉：
 * 沿 header.parentSession 链回溯，祖先落在受信 combat 目录（或其 combat 分叉）即成立。
 * @param {{agentDir: string, sessionPath: string, header: any}} args
 * @returns {boolean}
 */
export function hasHistoricalCombatLineage({ agentDir, sessionPath, header }) {
  const combatDir = sessionDirForMode(agentDir, "combat");
  const prepDir = sessionDirForMode(agentDir, "prep");
  const seen = new Set();
  let currentPath = path.resolve(sessionPath);
  let currentHeader = header;
  for (let depth = 0; depth < 64; depth++) {
    const parent = currentHeader?.parentSession;
    if (typeof parent !== "string" || !parent) return false;
    const resolved = path.isAbsolute(parent)
      ? path.resolve(parent)
      : path.resolve(path.dirname(currentPath), parent);
    const key = pathKey(resolved);
    if (seen.has(key)) return false;
    seen.add(key);
    if (isPathInside(combatDir, resolved)) return true;
    if (!isPathInside(prepDir, resolved)) return false;
    if (!existsSync(resolved)) return false;
    let entries;
    try { entries = readEntries(resolved); } catch { return false; }
    if (readSessionMode({ getEntries: () => entries }) !== "combat") return false;
    currentHeader = entries[0];
    currentPath = resolved;
  }
  return false;
}

/**
 * @param {any} header
 * @param {string} [name]
 * @returns {any}
 */
function assertValidHeader(header, name = "") {
  if (header?.type !== "session" || typeof header.id !== "string" || !/^[\w-]{1,128}$/.test(header.id)) {
    throw new SessionModeError("INVALID_SESSION_HEADER", `Invalid session header${name ? `: ${name}` : ""}`);
  }
  return header;
}

/**
 * 校验一份会话 entries 是否属于统一库存：
 * - combat 目录只接受 combat marker；
 * - prep 目录接受 prep marker，或由历史 combat 分叉而来的 combat marker；
 * - 两个受信目录之外一律拒绝。
 * @param {{agentDir: string, sessionPath: string, entries: any[]}} args
 * @returns {{directory: SessionMode, mode: SessionMode, sourceMode: SessionMode, header: any}}
 */
export function validateUnifiedSessionEntries({ agentDir, sessionPath, entries }) {
  const directory = sessionDirectoryForPath(agentDir, sessionPath);
  if (!directory) {
    throw new SessionModeError("SESSION_PATH_OUTSIDE_UNIFIED_DIR", "会话文件不在统一的会话目录内");
  }
  const header = assertValidHeader(entries[0], path.basename(sessionPath));
  const mode = readSessionMode({ getEntries: () => entries });
  if (!mode) throw new SessionModeError("SESSION_MODE_MISSING", "已有会话缺少 Arcane 模式标记");
  if (directory === "combat" && mode !== "combat") {
    throw new SessionModeError("SESSION_SOURCE_REJECTED", "combat 目录只接受 combat 标记的会话");
  }
  if (directory === "prep" && mode === "combat" && !hasHistoricalCombatLineage({ agentDir, sessionPath, header })) {
    throw new SessionModeError("SESSION_SOURCE_REJECTED", "prep 目录不接受外部 combat 会话");
  }
  return { directory, mode, sourceMode: mode, header };
}

/**
 * 从磁盘读取并校验一份统一库存会话，返回 entries/header/sourceMode。
 * @param {{agentDir: string, sessionPath: string}} args
 * @returns {{directory: SessionMode, mode: SessionMode, sourceMode: SessionMode, header: any, entries: any[], path: string}}
 */
export function readUnifiedStoredSession({ agentDir, sessionPath }) {
  if (!sessionDirectoryForPath(agentDir, sessionPath)) {
    throw new SessionModeError("SESSION_PATH_OUTSIDE_UNIFIED_DIR", "会话文件不在统一的会话目录内");
  }
  const entries = readEntries(sessionPath);
  const validated = validateUnifiedSessionEntries({ agentDir, sessionPath, entries });
  return { ...validated, entries, path: sessionPath };
}

/**
 * 统一 claim（供 create/open/attach 集成）：
 * - 新会话：必须位于 prep 目录，追加 prep marker；
 * - 已有会话：按目录规则校验合法来源，原文件原路径追加，不要求等于当前 profile；
 * - 不根据目录静默认领缺 marker 的文件。
 * @param {any} sessionManager
 * @param {{agentDir?: string}} [options]
 * @returns {UnifiedClaimResult}
 */
export function claimUnifiedSession(sessionManager, { agentDir } = {}) {
  if (!agentDir) throw new SessionModeError("INVALID_AGENT_DIR", "缺少 agentDir");
  const sessionFile = sessionManager.getSessionFile?.();
  if (typeof sessionFile !== "string" || !sessionFile) {
    throw new SessionModeError("INVALID_SESSION_PATH", "会话没有可用的文件路径");
  }
  const directory = sessionDirectoryForPath(agentDir, sessionFile);
  if (!directory) {
    throw new SessionModeError("SESSION_PATH_OUTSIDE_UNIFIED_DIR", "会话文件不在统一的会话目录内");
  }
  const entries = sessionManager.getEntries();
  const actual = readSessionMode(sessionManager);
  if (actual) {
    const bodyEntries = entries.filter((entry) => entry?.type !== "session");
    const header = assertValidHeader(sessionManager.getHeader?.() ?? bodyEntries[0], path.basename(sessionFile));
    validateUnifiedSessionEntries({ agentDir, sessionPath: sessionFile, entries: [header, ...bodyEntries] });
    return { sourceMode: actual, mode: actual, directory, path: sessionFile, header, created: false };
  }

  if (existsSync(sessionFile) || entries.some((entry) => entry.type !== "session")) {
    throw new SessionModeError("SESSION_MODE_MISSING", "已有会话缺少 Arcane 模式标记");
  }
  if (directory !== "prep") {
    throw new SessionModeError("SESSION_SOURCE_REJECTED", "新会话必须写入 prep 目录");
  }
  sessionManager.appendCustomEntry(ARCANE_SESSION_MARKER, {
    mode: UNIFIED_PROFILE_MODE,
    schemaVersion: ARCANE_SESSION_SCHEMA_VERSION,
  });
  return {
    sourceMode: UNIFIED_PROFILE_MODE,
    mode: UNIFIED_PROFILE_MODE,
    directory,
    path: sessionFile,
    header: sessionManager.getHeader?.() ?? null,
    created: true,
  };
}

/**
 * attach 阶段复用同一 claim 语义。
 * @param {any} sessionManager
 * @param {{agentDir?: string}} [options]
 * @returns {UnifiedClaimResult}
 */
export function attachUnifiedSession(sessionManager, options = {}) {
  return claimUnifiedSession(sessionManager, options);
}

/** @type {any} */
let defaultSessionManager = null;
/**
 * @param {any} [provided]
 * @returns {any}
 */
function resolveSessionManager(provided) {
  if (provided) return provided;
  if (!defaultSessionManager) {
    const require = createRequire(import.meta.url);
    defaultSessionManager = require("@earendil-works/pi-coding-agent").SessionManager;
  }
  if (!defaultSessionManager) {
    throw new SessionModeError("SESSION_MANAGER_UNAVAILABLE", "无法加载 Pi SessionManager");
  }
  return defaultSessionManager;
}

/**
 * 将新会话的 header + marker 连同 openSync("wx") 身份先行落盘。
 * @param {any} sessionManager
 * @param {string} [sessionDir]
 * @param {{SessionManager?: any}} [options]
 * @returns {any}
 */
export function persistNewUnifiedSession(sessionManager, sessionDir, { SessionManager } = {}) {
  const file = sessionManager.getSessionFile();
  const directory = sessionDir ?? path.dirname(file);
  mkdirSync(directory, { recursive: true });
  const fd = openSync(file, "wx");
  try {
    writeFileSync(fd, [sessionManager.getHeader(), ...sessionManager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return resolveSessionManager(SessionManager).open(file, directory);
}

/**
 * 创建统一会话：新文件落 prep 目录并带 prep marker，默认先落盘身份。
 * @param {{cwd?: string, agentDir?: string, persist?: boolean, SessionManager?: any}} [options]
 * @returns {any}
 */
export function createUnifiedSessionManager({ cwd, agentDir, persist = true, SessionManager } = {}) {
  const Sdk = resolveSessionManager(SessionManager);
  const directory = sessionDirForMode(agentDir, UNIFIED_PROFILE_MODE);
  const manager = Sdk.create(cwd, directory);
  claimUnifiedSession(manager, { agentDir });
  return persist ? persistNewUnifiedSession(manager, directory, { SessionManager: Sdk }) : manager;
}

/**
 * 打开统一库存中的已有会话：按原路径读取；传给 Pi 的后续 /new,/branch 目录
 * 统一指向 prep，因此历史 combat 的后续分叉仍会落在统一目录。
 * @param {{sessionPath?: string, agentDir?: string, sessionDir?: string, SessionManager?: any}} [options]
 * @returns {any}
 */
export function openUnifiedSessionManager({ sessionPath, agentDir, sessionDir, SessionManager } = {}) {
  if (!sessionDirectoryForPath(agentDir, sessionPath)) {
    throw new SessionModeError("SESSION_PATH_OUTSIDE_UNIFIED_DIR", "会话文件不在统一的会话目录内");
  }
  if (!statSync(sessionPath).isFile()) throw new Error("Session path is not a file");
  const followUpDir = sessionDir ?? sessionDirForMode(agentDir, UNIFIED_PROFILE_MODE);
  const manager = resolveSessionManager(SessionManager).open(sessionPath, followUpDir);
  claimUnifiedSession(manager, { agentDir });
  return manager;
}

/**
 * 兼容旧调用方（现有 AgentHost / 旧测试）的严格单模式 claim：
 * 新 SessionManager 尚未创建 JSONL；此时把 marker 追加到内存树。
 * 已有文件必须自带 marker，绝不根据所在目录静默认领。
 * @param {any} sessionManager
 * @param {string} expectedMode
 * @returns {"prep" | "combat"}
 */
export function claimSessionMode(sessionManager, expectedMode) {
  const mode = assertSessionMode(expectedMode);
  const actual = readSessionMode(sessionManager);
  if (actual) {
    if (actual !== mode) {
      throw new SessionModeError(
        "SESSION_MODE_MISMATCH",
        `会话属于 ${actual} 模式，不能由 ${mode} 模式打开`
      );
    }
    return actual;
  }

  const sessionFile = sessionManager.getSessionFile?.();
  if (sessionFile && existsSync(sessionFile)) {
    throw new SessionModeError("SESSION_MODE_MISSING", "已有会话缺少 Arcane 模式标记");
  }
  sessionManager.appendCustomEntry(ARCANE_SESSION_MARKER, {
    mode,
    schemaVersion: ARCANE_SESSION_SCHEMA_VERSION,
  });
  return mode;
}
