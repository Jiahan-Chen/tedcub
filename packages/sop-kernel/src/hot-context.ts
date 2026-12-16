import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWorkflowSubRoom, WORKFLOW_STAGE_MARKER, type AppLocale, type VirtualRoom } from "./types.js";

export interface HotProjectEntry {
  id: string;
  label: string;
  root: string;
  topic?: string;
  partners: string[];
  keyFiles: string[];
  hits: number;
  lastActive: string;
  pinned?: boolean;
}

export interface HotScriptEntry {
  label: string;
  path: string;
  purpose?: string;
  lastUsed: string;
  hits: number;
  inScratch?: boolean;
}

export interface HotDecisionEntry {
  decision: string;
  room: string;
  partner?: string;
  timestamp: string;
}

export interface HotContextData {
  version: string;
  updatedAt: string;
  projects: HotProjectEntry[];
  scripts: HotScriptEntry[];
  decisions: HotDecisionEntry[];
}

const HALF_LIFE_DAYS = 7;
const MAX_TRACKED_HITS = 24;
const MAX_PROJECTS = 20;
const MAX_SCRIPTS = 12;
const MAX_DECISIONS = 14;
const MAX_KEY_FILES_PER_PROJECT = 6;
const MAX_PARTNERS_PER_PROJECT = 6;
const EPHEMERAL_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".mp4",
  ".mov",
  ".m4v",
  ".wav",
  ".mp3",
  ".aac",
]);
const EPHEMERAL_KEYFILE_EXTENSIONS = new Set([
  ...EPHEMERAL_MEDIA_EXTENSIONS,
  ".log",
  ".tmp",
  ".bak",
  ".map",
  ".pyc",
  ".ico",
  ".woff",
  ".woff2",
]);
const GENERIC_PROJECT_NAMES = new Set([
  "app",
  "apps",
  "api",
  "web",
  "src",
  "cli",
  "doc",
  "docs",
  "test",
  "tests",
  "core",
  "main",
  "dev",
  "ops",
  "bot",
  "code",
  "repo",
  "home",
  "data",
  "tmp",
  "demo",
]);

const IGNORED_PATH_SEGMENTS = [
  "/node_modules/",
  "/.git/",
  "/dist/",
  "/__pycache__/",
  "/.venv/",
  "/.next/",
  "/data/uploads/",
];

const SCRIPT_EXTENSIONS = new Set([".py", ".sh", ".mjs", ".cjs", ".ts", ".js", ".rb"]);
const CONTAINER_DIR_NAMES = new Set(["projects", "packages", "apps", "services", "workspaces", "runs"]);
const PROJECT_ROOT_MARKERS = [
  "sop-workspace.yaml",
  ".git",
  "package.json",
  "pyproject.toml",
  "SOP.md",
];
const INTERNAL_SUBDIR_NAMES = new Set([
  "scripts",
  "drafts",
  "masters",
  "runs",
  "docs",
  "src",
  "tests",
  "test",
  "shared",
  "units",
  "assets",
  "data",
  "engine",
  "uploads",
  "sfx",
  "bgm",
  "audio",
  "video",
  "images",
  "fonts",
  "icons",
  "media",
  "voice",
  "voices",
]);
const NON_PROJECT_PSEUDO_ROUTE_RE = /^\/(?:api|v[12]|oauth|graphql)(?:\/|$)/i;

export function hasMalformedPathSyntax(filePath: string): boolean {
  const s = (filePath || "").trim();
  if (!s) return true;
  if (/[*?<>|;`${}()[\]"'\r\n]|%0?\d+[dsx]/.test(s)) return true;
  // Trailing backslash on POSIX paths (e.g. shell-escaped space truncated at whitespace: ".../Library/Application\")
  if (s.startsWith("/") && s.endsWith("\\")) return true;
  return false;
}

function isMultiProjectContainerMount(dir: string): boolean {
  if (isProjectRootDir(dir)) return false;
  // Monorepo/site wrapper folders with their own .gitignore are real projects, not shelf containers
  if (fs.existsSync(path.join(dir, ".gitignore"))) return false;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    let childProjectCount = 0;
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      if (isProjectRootDir(path.join(dir, ent.name))) {
        childProjectCount += 1;
        if (childProjectCount >= 2) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}
const PLACEHOLDER_DECISION_RE = /^初始化协作群，采用 SOP 外置状态/;
const PLACEHOLDER_OR_FILLER_TOPIC_RE =
  /^(?:待首轮实质话题自动定型|初始化协作群.*|与「.+」持续协作|我觉得可以|可以|好的|好|行|收到|没问题|明白了|知道了|嗯+|继续|直接开始(?:开发|执行|吧)?|直接开工|开始吧|开工吧|全量审核通过|审核通过|通过|同意|赞成|确认|已确认|没意见|按这个来|就这样|ok|okay|yes|yep|sure|done|go|go ahead|lgtm|approved|thanks|thank you|谢谢|你看到了么什么|你好|嗨|hi|hello)[。！!？?.,，、\s]*$/i;

function isProjectRootDir(dir: string): boolean {
  try {
    return PROJECT_ROOT_MARKERS.some((marker) => fs.existsSync(path.join(dir, marker)));
  } catch {
    return false;
  }
}

export function sanitizeHotTopic(raw?: string): string | undefined {
  const cleaned = (raw || "").replace(/\s+/g, " ").trim().slice(0, 90);
  if (!cleaned || cleaned.length < 5) return undefined;
  if (PLACEHOLDER_OR_FILLER_TOPIC_RE.test(cleaned)) return undefined;
  return cleaned;
}

export function isPlaceholderHotDecision(raw?: string): boolean {
  const cleaned = (raw || "").trim();
  if (!cleaned) return true;
  return PLACEHOLDER_DECISION_RE.test(cleaned);
}

function quoteYaml(val: string): string {
  const cleaned = String(val ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const escaped = cleaned.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function stripUnquotedInlineComment(raw: string): string {
  let inQuote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && inQuote === '"') {
      escape = true;
      continue;
    }
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteYaml(raw: string): string {
  const s = stripUnquotedInlineComment(raw);
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseInlineList(raw: string): string[] {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const out: string[] = [];
  let cur = "";
  let inQuote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && inQuote === '"') {
      cur += ch;
      escape = true;
      continue;
    }
    if (inQuote) {
      cur += ch;
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      const item = unquoteYaml(cur);
      if (item) out.push(item);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const last = unquoteYaml(cur);
  if (last) out.push(last);
  return out;
}

export function serializeHotContextYaml(data: HotContextData): string {
  const lines: string[] = [
    "# Private local working-focus ledger (shared across Tedcub / Antigravity / Claude Code)",
    "# Auto-updated by runtime with 7-day half-life decay; never commit to public repositories.",
    `version: ${quoteYaml(data.version || "1")}`,
    `updated_at: ${quoteYaml(data.updatedAt || new Date().toISOString())}`,
    "",
  ];

  lines.push("projects:");
  if (data.projects.length === 0) {
    lines.push("  []");
  } else {
    for (const p of data.projects) {
      lines.push(`  - id: ${quoteYaml(p.id)}`);
      lines.push(`    label: ${quoteYaml(p.label)}`);
      lines.push(`    root: ${quoteYaml(p.root)}`);
      if (p.topic) lines.push(`    topic: ${quoteYaml(p.topic)}`);
      lines.push(
        `    partners: [${p.partners.map((x) => quoteYaml(x)).join(", ")}]`,
      );
      lines.push(
        `    key_files: [${p.keyFiles.map((x) => quoteYaml(x)).join(", ")}]`,
      );
      lines.push(`    hits: ${Math.max(1, Math.round(p.hits || 1))}`);
      lines.push(`    last_active: ${quoteYaml(p.lastActive)}`);
      lines.push(`    pinned: ${p.pinned ? "true" : "false"}`);
    }
  }

  lines.push("", "scripts:");
  if (data.scripts.length === 0) {
    lines.push("  []");
  } else {
    for (const s of data.scripts) {
      lines.push(`  - label: ${quoteYaml(s.label)}`);
      lines.push(`    path: ${quoteYaml(s.path)}`);
      if (s.purpose) lines.push(`    purpose: ${quoteYaml(s.purpose)}`);
      lines.push(`    last_used: ${quoteYaml(s.lastUsed)}`);
      lines.push(`    hits: ${Math.max(1, Math.round(s.hits || 1))}`);
      if (s.inScratch) lines.push("    in_scratch: true");
    }
  }

  lines.push("", "decisions:");
  if (data.decisions.length === 0) {
    lines.push("  []");
  } else {
    for (const d of data.decisions) {
      lines.push(`  - decision: ${quoteYaml(d.decision)}`);
      lines.push(`    room: ${quoteYaml(d.room)}`);
      if (d.partner) lines.push(`    partner: ${quoteYaml(d.partner)}`);
      lines.push(`    timestamp: ${quoteYaml(d.timestamp)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function parseHotContextYaml(raw: string): HotContextData {
  const result: HotContextData = {
    version: "1",
    updatedAt: new Date().toISOString(),
    projects: [],
    scripts: [],
    decisions: [],
  };
  if (!raw || !raw.trim()) return result;

  let section: "root" | "projects" | "scripts" | "decisions" = "root";
  let currentItem: Record<string, string> | null = null;
  let listField: string | null = null;
  let listItems: string[] = [];

  const flushListField = () => {
    if (currentItem && listField) {
      currentItem[listField] = JSON.stringify(listItems);
    }
    listField = null;
    listItems = [];
  };

  const flushItem = () => {
    flushListField();
    if (!currentItem) return;
    if (section === "projects" && currentItem.root) {
      const partners = parseStoredArray(currentItem.partners);
      const keyFiles = parseStoredArray(currentItem.key_files);
      result.projects.push({
        id: currentItem.id || path.basename(currentItem.root),
        label: currentItem.label || path.basename(currentItem.root),
        root: currentItem.root,
        topic: currentItem.topic || undefined,
        partners,
        keyFiles,
        hits: Math.max(1, Number(currentItem.hits) || 1),
        lastActive: currentItem.last_active || result.updatedAt,
        pinned: currentItem.pinned === "true",
      });
    } else if (section === "scripts" && currentItem.path) {
      result.scripts.push({
        label: currentItem.label || path.basename(currentItem.path),
        path: currentItem.path,
        purpose: currentItem.purpose || undefined,
        lastUsed: currentItem.last_used || result.updatedAt,
        hits: Math.max(1, Number(currentItem.hits) || 1),
        inScratch: currentItem.in_scratch === "true" || undefined,
      });
    } else if (section === "decisions" && currentItem.decision) {
      result.decisions.push({
        decision: currentItem.decision,
        room: currentItem.room || "未知会话",
        partner: currentItem.partner || undefined,
        timestamp: currentItem.timestamp || result.updatedAt,
      });
    }
    currentItem = null;
  };

  for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      // Support valid 0-indented YAML sequence items (`projects:\n- id: ...`)
      if (section !== "root" && trimmed.startsWith("- ")) {
        flushItem();
        currentItem = {};
        const rest = trimmed.slice(2).trim();
        const colonIdx = rest.indexOf(":");
        if (colonIdx > 0) {
          const k = rest.slice(0, colonIdx).trim();
          const v = rest.slice(colonIdx + 1).trim();
          currentItem[k] = unquoteYaml(v);
        }
        continue;
      }
      flushItem();
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = trimmed.slice(colonIdx + 1).trim();
      if (key === "projects" || key === "active_projects" || key === "activeProjects") {
        section = "projects";
      } else if (
        key === "scripts" ||
        key === "recent_assets" ||
        key === "recentAssets" ||
        key === "recent_scripts"
      ) {
        section = "scripts";
      } else if (key === "decisions" || key === "recent_decisions" || key === "recentDecisions") {
        section = "decisions";
      } else {
        section = "root";
        if (key === "version" && val) result.version = unquoteYaml(val);
        if (key === "updated_at" && val) result.updatedAt = unquoteYaml(val);
      }
      continue;
    }

    if (trimmed === "[]") {
      continue;
    }

    // List item belonging to a multi-line nested array (e.g. `      - "/abs/path"`)
    if (listField && indent >= 4 && trimmed.startsWith("- ")) {
      listItems.push(unquoteYaml(trimmed.slice(2)));
      continue;
    }

    // New object entry inside projects / scripts / decisions (`  - key: val`)
    if (indent >= 2 && indent <= 4 && trimmed.startsWith("- ")) {
      flushItem();
      currentItem = {};
      const rest = trimmed.slice(2).trim();
      const colonIdx = rest.indexOf(":");
      if (colonIdx > 0) {
        const k = rest.slice(0, colonIdx).trim();
        const v = rest.slice(colonIdx + 1).trim();
        currentItem[k] = unquoteYaml(v);
      }
      continue;
    }

    // Field of current object (`    key: val` or 2-space field under 0-indented `- `)
    if (currentItem && indent >= 2) {
      flushListField();
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) continue;
      const k = trimmed.slice(0, colonIdx).trim();
      const v = trimmed.slice(colonIdx + 1).trim();
      if (!v && (k === "partners" || k === "key_files")) {
        listField = k;
        listItems = [];
      } else if (v.startsWith("[") && v.endsWith("]") && (k === "partners" || k === "key_files")) {
        currentItem[k] = JSON.stringify(parseInlineList(v));
      } else {
        currentItem[k] = unquoteYaml(v);
      }
    }
  }
  flushItem();

  return result;
}

function parseStoredArray(raw?: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  } catch {
    return parseInlineList(raw);
  }
}

export function computeHotScore(
  hits: number,
  lastActiveIso: string,
  pinned = false,
  nowMs = Date.now(),
): number {
  const ts = Date.parse(lastActiveIso);
  const ageDays = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / (1000 * 60 * 60 * 24)) : 7;
  const decay = Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
  const cappedHits = Math.min(MAX_TRACKED_HITS, Math.max(1, hits || 1));
  const base = cappedHits + (pinned ? 12 : 0);
  return Number((base * decay + (pinned ? 4 : 0)).toFixed(3));
}

export function isEphemeralMediaFile(filePath: string): boolean {
  const ext = path.extname(filePath || "").toLowerCase();
  return EPHEMERAL_MEDIA_EXTENSIONS.has(ext);
}

export function isEphemeralKeyFile(filePath: string): boolean {
  const ext = path.extname(filePath || "").toLowerCase();
  return EPHEMERAL_KEYFILE_EXTENSIONS.has(ext);
}

function normalizePathForCompare(p: string): string {
  let resolved = path.resolve(p);
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync(resolved);
    }
  } catch {
    // Keep path.resolve fallback for non-existent paths
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrSubpath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isBroadContainerDir(dirNorm: string, mountAbsPaths: string[] = []): boolean {
  if (path.dirname(dirNorm) === dirNorm) return true;
  if (dirNorm === normalizePathForCompare(os.homedir())) return true;
  return mountAbsPaths.some((m) => normalizePathForCompare(m) === dirNorm);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isTopicAlignedWithProject(
  topic: string | undefined,
  projectRoot: string,
  label: string,
  roomWorkspacePaths?: string | string[],
  mountAbsPaths: string[] = [],
): boolean {
  if (!topic) return false;
  const wsList = (Array.isArray(roomWorkspacePaths) ? roomWorkspacePaths : [roomWorkspacePaths || ""])
    .map((w) => w.trim())
    .filter(Boolean);
  const normRoot = normalizePathForCompare(projectRoot);
  for (const ws of wsList) {
    const normWs = normalizePathForCompare(ws);
    if (normRoot === normWs || isSameOrSubpath(normWs, normRoot)) {
      return true;
    }
    if (!isBroadContainerDir(normWs, mountAbsPaths) && isSameOrSubpath(normRoot, normWs)) {
      return true;
    }
  }
  const lowTopic = topic.toLowerCase();
  const candidates = [label, path.basename(path.resolve(projectRoot))]
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x.length >= 3 && !GENERIC_PROJECT_NAMES.has(x));
  return candidates.some((c) => {
    if (/^[a-z0-9._-]+$/.test(c)) {
      return new RegExp(`(?<![a-z0-9])${escapeRegExp(c)}(?![a-z0-9])`, "i").test(lowTopic);
    }
    return lowTopic.includes(c);
  });
}

export function isScratchScriptPath(filePath: string): boolean {
  if (hasMalformedPathSyntax(filePath)) return false;
  const normalized = filePath.replace(/\\/g, "/");
  const ext = path.extname(normalized).toLowerCase();
  if (!SCRIPT_EXTENSIONS.has(ext)) return false;
  return (
    normalized.includes("/.gemini/antigravity/brain/") ||
    normalized.includes("/scratch/") ||
    normalized.startsWith("/tmp/") ||
    normalized.startsWith("/var/folders/")
  );
}

export function isNoisePath(filePath: string, allowedMountRoots: string[] = []): boolean {
  // Reject malformed / pseudo paths BEFORE normalizing backslashes (catches POSIX trailing `\` shell escapes)
  if (hasMalformedPathSyntax(filePath)) return true;
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (!normalized || !path.isAbsolute(normalized)) return true;
  const trimmedNoTrail = normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  const homeNorm = path.resolve(os.homedir()).replace(/\\/g, "/").replace(/\/+$/, "");
  if (
    trimmedNoTrail === "/" ||
    trimmedNoTrail === "/Users" ||
    trimmedNoTrail === "/home" ||
    trimmedNoTrail === homeNorm ||
    NON_PROJECT_PSEUDO_ROUTE_RE.test(trimmedNoTrail)
  ) {
    return true;
  }
  if (
    normalized.includes("/.gemini/antigravity/brain/") ||
    normalized.includes("/scratch/") ||
    trimmedNoTrail === `${homeNorm}/.tedcub` ||
    normalized.includes("/.tedcub/") ||
    trimmedNoTrail === `${homeNorm}/.gemini` ||
    normalized.includes("/.gemini/") ||
    trimmedNoTrail === `${homeNorm}/.antigravity` ||
    normalized.includes("/.antigravity/")
  ) {
    return true;
  }
  for (const seg of IGNORED_PATH_SEGMENTS) {
    if (normalized.includes(seg)) return true;
  }
  const inAllowedMount = allowedMountRoots.some((m) => {
    const mNorm = path.resolve(m).replace(/\\/g, "/");
    return normalized === mNorm || normalized.startsWith(mNorm + "/");
  });
  if (!inAllowedMount) {
    const lowNorm = normalized.toLowerCase();
    if (
      normalized.startsWith("/var/folders/") ||
      normalized.startsWith("/tmp/") ||
      normalized.startsWith("/private/tmp/") ||
      normalized.startsWith("/dev/") ||
      normalized.startsWith("/etc/") ||
      normalized.startsWith("/proc/") ||
      normalized.startsWith("/sys/") ||
      normalized === "/opt/homebrew" ||
      normalized.startsWith("/opt/homebrew/") ||
      normalized === "/Applications" ||
      normalized.startsWith("/Applications/") ||
      normalized.startsWith("/System/") ||
      normalized.startsWith("/Library/") ||
      normalized.startsWith("/usr/") ||
      normalized.startsWith("/bin/") ||
      normalized.startsWith("/sbin/") ||
      normalized.includes("/.local/") ||
      normalized.includes("/.config/") ||
      normalized.includes("/.cargo/") ||
      normalized.includes("/.npm/") ||
      normalized.includes("/.cache/") ||
      normalized.startsWith(`${homeNorm}/Library/`) ||
      trimmedNoTrail === `${homeNorm}/Library` ||
      normalized.includes("/Library/Caches/") ||
      normalized.includes("/Library/Application Support/") ||
      lowNorm.includes("/appdata/local/temp/") ||
      /^[a-z]:\/windows(?:\/|$)/.test(lowNorm) ||
      /^[a-z]:\/program files(?: \(x86\))?(?:\/|$)/.test(lowNorm) ||
      /^[a-z]:\/programdata(?:\/|$)/.test(lowNorm)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Infers a stable project root directory from an arbitrary touched file/folder path.
 * Uses known SOP hub mounts first (preferring direct child project dirs), then VCS/manifest markers.
 */
export function inferProjectRoot(
  rawPath: string,
  mountAbsPaths: string[] = [],
): string | null {
  if (!rawPath || !path.isAbsolute(rawPath)) return null;
  const resolved = path.resolve(rawPath);
  if (isNoisePath(resolved, mountAbsPaths)) return null;

  let startDir = resolved;
  try {
    const st = fs.statSync(resolved);
    if (st.isFile()) {
      startDir = path.dirname(resolved);
    }
  } catch {
    // Path may not exist yet or was created dynamically; infer from extension
    if (path.extname(resolved)) {
      startDir = path.dirname(resolved);
    }
  }

  // 1. Check against known SOP mounts (longest mount prefix wins)
  const sortedMounts = mountAbsPaths
    .map((m) => path.resolve(m))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  for (const mountRoot of sortedMounts) {
    if (startDir === mountRoot) {
      if (isMultiProjectContainerMount(mountRoot)) return null;
      return mountRoot;
    }
    if (startDir.startsWith(mountRoot + path.sep)) {
      // If the mount root itself is already a standalone project (has sop-workspace.yaml / .git / package.json),
      // keep the mount root as the project boundary instead of splitting `scripts/`, `drafts/`, `runs/` into fake projects!
      if (isProjectRootDir(mountRoot)) {
        return mountRoot;
      }
      const rel = path.relative(mountRoot, startDir);
      const parts = rel.split(path.sep).filter(Boolean);
      if (parts.length === 0) return isMultiProjectContainerMount(mountRoot) ? null : mountRoot;
      if (INTERNAL_SUBDIR_NAMES.has(parts[0].toLowerCase())) {
        return isMultiProjectContainerMount(mountRoot) ? null : mountRoot;
      }
      // If first segment is a generic container folder like `projects/`, take 2 levels
      if (parts.length >= 2 && CONTAINER_DIR_NAMES.has(parts[0].toLowerCase())) {
        return path.join(mountRoot, parts[0], parts[1]);
      }
      return path.join(mountRoot, parts[0]);
    }
  }

  // 2. Walk upward looking for innermost `.git` or `sop-workspace.yaml` below homedir
  const home = path.resolve(os.homedir());
  let cursor = startDir;
  let gitRoot: string | null = null;
  let manifestRoot: string | null = null;

  for (let depth = 0; depth < 8; depth += 1) {
    if (cursor === home || cursor === path.dirname(cursor)) break;
    if (
      !gitRoot &&
      (fs.existsSync(path.join(cursor, ".git")) ||
        fs.existsSync(path.join(cursor, "sop-workspace.yaml")))
    ) {
      gitRoot = cursor;
    }
    if (
      !manifestRoot &&
      (fs.existsSync(path.join(cursor, "package.json")) ||
        fs.existsSync(path.join(cursor, "pyproject.toml")) ||
        fs.existsSync(path.join(cursor, "SOP.md")) ||
        fs.existsSync(path.join(cursor, "README.md")))
    ) {
      manifestRoot = cursor;
    }
    cursor = path.dirname(cursor);
  }

  const resolvedRoot = gitRoot || manifestRoot || startDir;
  if (
    resolvedRoot === home ||
    resolvedRoot === path.dirname(resolvedRoot) ||
    isNoisePath(resolvedRoot, mountAbsPaths)
  ) {
    return null;
  }
  return resolvedRoot;
}

function makeProjectId(rootPath: string): string {
  const base = path.basename(rootPath).trim() || "project";
  return base.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, "-").slice(0, 48);
}

/**
 * Atomic file-backed store for `hot-context.yaml` (Layer 2A).
 * Shared across Tedcub, Antigravity, and Claude Code via plain human-readable YAML.
 */
export class HotContextStore {
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  getFilePath(): string {
    return this.filePath;
  }

  setFilePath(nextPath: string): void {
    this.filePath = path.resolve(nextPath);
  }

  load(): HotContextData {
    try {
      if (!fs.existsSync(this.filePath)) {
        return {
          version: "1",
          updatedAt: new Date().toISOString(),
          projects: [],
          scripts: [],
          decisions: [],
        };
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = parseHotContextYaml(raw);
      // Self-heal on load: strip malformed/system-noise projects, keyFiles, and duplicate scripts
      parsed.projects = parsed.projects.filter((p) => {
        if (!p.root || hasMalformedPathSyntax(p.root)) return false;
        const norm = p.root.replace(/\\/g, "/").replace(/\/+$/, "");
        const homeNorm = path.resolve(os.homedir()).replace(/\\/g, "/").replace(/\/+$/, "");
        if (norm === "/" || norm === "/Users" || norm === "/home" || norm === homeNorm) return false;
        if (
          norm.startsWith("/System/") ||
          norm.startsWith("/Library/") ||
          norm.startsWith("/Applications") ||
          norm.startsWith("/opt/homebrew") ||
          norm.startsWith("/usr/") ||
          norm.startsWith("/dev/") ||
          norm.startsWith(`${homeNorm}/Library`) ||
          norm.includes("/.tedcub") ||
          norm.includes("/.gemini")
        ) {
          return false;
        }
        if (!p.pinned && isMultiProjectContainerMount(p.root)) return false;
        return true;
      });
      for (const p of parsed.projects) {
        p.hits = Math.min(MAX_TRACKED_HITS, Math.max(1, p.hits || 1));
        p.keyFiles = p.keyFiles
          .filter((f) => !hasMalformedPathSyntax(f) && !isEphemeralKeyFile(f))
          .slice(0, MAX_KEY_FILES_PER_PROJECT);
      }
      const seenScriptPaths = new Set<string>();
      parsed.scripts = parsed.scripts.filter((s) => {
        if (!s.path || hasMalformedPathSyntax(s.path)) return false;
        const key = process.platform === "win32" ? s.path.toLowerCase() : s.path;
        if (seenScriptPaths.has(key)) return false;
        seenScriptPaths.add(key);
        return true;
      });
      for (const s of parsed.scripts) {
        s.hits = Math.min(MAX_TRACKED_HITS, Math.max(1, s.hits || 1));
      }
      return parsed;
    } catch {
      return {
        version: "1",
        updatedAt: new Date().toISOString(),
        projects: [],
        scripts: [],
        decisions: [],
      };
    }
  }

  private withFileLock<T>(fn: () => T): T {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const lockPath = `${this.filePath}.lock`;
    const deadline = Date.now() + 600;
    let lockFd: number | null = null;

    while (lockFd === null) {
      try {
        lockFd = fs.openSync(lockPath, "wx", 0o600);
        fs.writeFileSync(lockFd, `${process.pid}:${Date.now()}\n`, "utf8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") break;
        // Reclaim stale lock left by a crashed process (>10s old)
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 10_000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) break;
        // Short synchronous backoff using Atomics.wait (0 CPU spin)
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8);
        } catch {
          // fallback if SharedArrayBuffer is disabled
        }
      }
    }

    try {
      return fn();
    } finally {
      if (lockFd !== null) {
        try {
          fs.closeSync(lockFd);
        } catch {
          // ignore
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
      }
    }
  }

  save(data: HotContextData): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    data.updatedAt = new Date().toISOString();

    const nowMs = Date.now();
    data.projects = [...data.projects]
      .sort(
        (a, b) =>
          computeHotScore(b.hits, b.lastActive, b.pinned, nowMs) -
          computeHotScore(a.hits, a.lastActive, a.pinned, nowMs),
      )
      .slice(0, MAX_PROJECTS);

    data.scripts = [...data.scripts]
      .sort(
        (a, b) =>
          computeHotScore(b.hits, b.lastUsed, false, nowMs) -
          computeHotScore(a.hits, a.lastUsed, false, nowMs),
      )
      .slice(0, MAX_SCRIPTS);

    data.decisions = [...data.decisions]
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      .slice(0, MAX_DECISIONS);

    const yamlText = serializeHotContextYaml(data);
    const nonce = crypto.randomBytes(6).toString("hex");
    const tmpPath = `${this.filePath}.${process.pid}.${nonce}.tmp`;
    fs.writeFileSync(tmpPath, yamlText, "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  recordPathActivity(params: {
    filePath: string;
    partnerName?: string;
    topic?: string;
    mountAbsPaths?: string[];
    pinned?: boolean;
    purpose?: string;
    roomWorkspacePath?: string;
    roomWorkspacePaths?: string[];
    overwriteTopic?: boolean;
  }): { project?: HotProjectEntry; script?: HotScriptEntry } {
    const rawPath = (params.filePath || "").trim();
    if (!rawPath || !path.isAbsolute(rawPath)) return {};

    return this.withFileLock(() => {
      const resolved = path.resolve(rawPath);
      const now = new Date().toISOString();
      const data = this.load();
      let recordedScript: HotScriptEntry | undefined;
      let recordedProject: HotProjectEntry | undefined;
      const cleanTopic = sanitizeHotTopic(params.topic);
      const cleanPurpose = sanitizeHotTopic(params.purpose) || cleanTopic;

      // 1. Track high-value scripts (including scratch audit/inspection scripts!)
      const ext = path.extname(resolved).toLowerCase();
      const inScratch = isScratchScriptPath(resolved);
      if (SCRIPT_EXTENSIONS.has(ext) && (!isNoisePath(resolved, params.mountAbsPaths || []) || inScratch)) {
        const label = path.basename(resolved);
        const existingScript = data.scripts.find((s) => s.path === resolved);
        if (existingScript) {
          existingScript.hits = Math.min(MAX_TRACKED_HITS, (existingScript.hits || 1) + 1);
          existingScript.lastUsed = now;
          if (cleanPurpose && !existingScript.purpose) {
            existingScript.purpose = cleanPurpose.slice(0, 100);
          }
          recordedScript = existingScript;
        } else {
          recordedScript = {
            label,
            path: resolved,
            purpose: cleanPurpose?.slice(0, 100),
            lastUsed: now,
            hits: 1,
            inScratch: inScratch || undefined,
          };
          data.scripts.unshift(recordedScript);
        }
      }

      // 2. Track active project root (skip temp/scratch/uploads/media noise)
      const root = isEphemeralMediaFile(resolved)
        ? null
        : inferProjectRoot(resolved, params.mountAbsPaths || []);
      if (root) {
        const existing = data.projects.find((p) => p.root === root);
        const isFileCandidate =
          resolved !== root &&
          !isNoisePath(resolved, params.mountAbsPaths || []) &&
          !isEphemeralKeyFile(resolved) &&
          (Boolean(path.extname(resolved)) ||
            (fs.existsSync(resolved) && fs.statSync(resolved).isFile()));
        const cleanPartner = params.partnerName?.trim();
        const baseName = path.basename(root);
        const wsHints =
          params.roomWorkspacePaths !== undefined
            ? params.roomWorkspacePaths
            : params.roomWorkspacePath;
        const allowTopicWrite =
          params.overwriteTopic === true
            ? true
            : params.overwriteTopic === false
              ? false
              : wsHints !== undefined
                ? isTopicAlignedWithProject(
                    cleanTopic,
                    root,
                    existing?.label || baseName,
                    wsHints,
                    params.mountAbsPaths || [],
                  )
                : true;

        if (existing) {
          existing.hits = Math.min(MAX_TRACKED_HITS, (existing.hits || 1) + 1);
          existing.lastActive = now;
          if (params.pinned !== undefined) existing.pinned = params.pinned;
          if (cleanTopic && allowTopicWrite) existing.topic = cleanTopic;
          if (cleanPartner) {
            existing.partners = [
              cleanPartner,
              ...existing.partners.filter((p) => p !== cleanPartner),
            ].slice(0, MAX_PARTNERS_PER_PROJECT);
          }
          if (isFileCandidate) {
            existing.keyFiles = [
              resolved,
              ...existing.keyFiles.filter((f) => f !== resolved),
            ].slice(0, MAX_KEY_FILES_PER_PROJECT);
          }
          recordedProject = existing;
        } else {
          recordedProject = {
            id: makeProjectId(root),
            label: baseName,
            root,
            topic: allowTopicWrite ? cleanTopic : undefined,
            partners: cleanPartner ? [cleanPartner] : [],
            keyFiles: isFileCandidate ? [resolved] : [],
            hits: 1,
            lastActive: now,
            pinned: Boolean(params.pinned),
          };
          data.projects.unshift(recordedProject);
        }
      }

      if (recordedProject || recordedScript) {
        this.save(data);
      }
      return { project: recordedProject, script: recordedScript };
    });
  }

  recordDecision(params: {
    decision: string;
    roomName: string;
    partnerName?: string;
    timestamp?: string;
  }): HotDecisionEntry | null {
    const cleaned = (params.decision || "").replace(/\s+/g, " ").trim().slice(0, 180);
    if (!cleaned || cleaned.length < 4 || isPlaceholderHotDecision(cleaned)) return null;

    return this.withFileLock(() => {
      const data = this.load();
      const now = params.timestamp || new Date().toISOString();
      const existingIdx = data.decisions.findIndex(
        (d) => d.decision.toLowerCase() === cleaned.toLowerCase(),
      );
      const entry: HotDecisionEntry = {
        decision: cleaned,
        room: params.roomName.trim() || "未知会话",
        partner: params.partnerName?.trim() || undefined,
        timestamp: now,
      };
      if (existingIdx >= 0) {
        data.decisions.splice(existingIdx, 1);
      }
      data.decisions.unshift(entry);
      this.save(data);
      return entry;
    });
  }

  pinProject(rootPath: string, label?: string, topic?: string): HotProjectEntry {
    const resolved = path.resolve(rootPath);
    return this.withFileLock(() => {
      const data = this.load();
      const now = new Date().toISOString();
      const cleanTopic = sanitizeHotTopic(topic);
      let proj = data.projects.find((p) => p.root === resolved);
      if (proj) {
        proj.pinned = true;
        proj.lastActive = now;
        if (label) proj.label = label;
        if (cleanTopic) proj.topic = cleanTopic;
      } else {
        proj = {
          id: makeProjectId(resolved),
          label: label || path.basename(resolved),
          root: resolved,
          topic: cleanTopic,
          partners: [],
          keyFiles: [],
          hits: 3,
          lastActive: now,
          pinned: true,
        };
        data.projects.unshift(proj);
      }
      this.save(data);
      return proj;
    });
  }

  /**
   * One-time bootstrap from existing rooms in chat.db so previously discovered assets
   * and decisions immediately populate `hot-context.yaml`.
   */
  seedFromRoomsIfEmpty(rooms: VirtualRoom[], mountAbsPaths: string[] = []): boolean {
    if (fs.existsSync(this.filePath)) {
      const cur = this.load();
      if (cur.projects.length > 0 || cur.decisions.length > 0 || cur.scripts.length > 0) {
        return false;
      }
    }

    const sortedRooms = [...rooms].sort(
      (a, b) => Date.parse(b.updatedAt || "") - Date.parse(a.updatedAt || ""),
    );
    let touched = false;
    for (const room of sortedRooms.slice(0, 30)) {
      const partner =
        room.personas.find((p) => p.id === room.primaryPersonaId)?.name ||
        room.personas[0]?.name ||
        room.name;
      const topic = sanitizeHotTopic(room.latestTopicSummary) || sanitizeHotTopic(room.runState?.goal);
      for (const asset of room.assets || []) {
        if ((asset.kind === "file" || asset.kind === "folder") && path.isAbsolute(asset.location)) {
          const res = this.recordPathActivity({
            filePath: asset.location,
            partnerName: partner,
            topic,
            mountAbsPaths,
          });
          if (res.project || res.script) touched = true;
        }
      }
      if (room.runState?.lastDecision?.trim() && !isPlaceholderHotDecision(room.runState.lastDecision)) {
        const d = this.recordDecision({
          decision: room.runState.lastDecision,
          roomName: room.name,
          partnerName: partner,
          timestamp: room.runState.updatedAt || room.updatedAt,
        });
        if (d) touched = true;
      }
    }
    return touched;
  }
}

export function computeHotContextDigest(data: HotContextData): string {
  const projSig = data.projects
    .slice(0, 6)
    .map((p) => `${p.root}:${p.hits}:${p.keyFiles[0] || ""}`)
    .join("|");
  const decSig = data.decisions
    .slice(0, 4)
    .map((d) => `${d.timestamp}:${d.decision.slice(0, 24)}`)
    .join("|");
  const scrSig = data.scripts
    .slice(0, 3)
    .map((s) => `${s.path}:${s.hits}`)
    .join("|");
  return `${projSig}#${decSig}#${scrSig}`;
}

/**
 * Formats a compact (<300 tokens) working-focus snapshot for segment-start system prompt injection.
 */
export function formatHotContextPrompt(
  data: HotContextData,
  locale: AppLocale = "zh-CN",
  options?: { maxProjects?: number; maxDecisions?: number; maxScripts?: number },
): string {
  const maxProjects = options?.maxProjects ?? 6;
  const maxDecisions = options?.maxDecisions ?? 4;
  const maxScripts = options?.maxScripts ?? 3;
  const nowMs = Date.now();
  const isZh = locale === "zh-CN";

  const topProjects = [...data.projects]
    .sort(
      (a, b) =>
        computeHotScore(b.hits, b.lastActive, b.pinned, nowMs) -
        computeHotScore(a.hits, a.lastActive, a.pinned, nowMs),
    )
    .slice(0, maxProjects);
  const topDecisions = data.decisions.slice(0, maxDecisions);
  const topScripts = data.scripts.slice(0, maxScripts);

  if (topProjects.length === 0 && topDecisions.length === 0 && topScripts.length === 0) {
    return "";
  }

  const lines: string[] = [
    isZh
      ? "=== 近期热点工作焦点（跨会话共享 hot-context · 优先直达，避免盲搜全盘） ==="
      : "=== Active Hot Workspace Focus (Cross-Session hot-context · Jump Direct, Avoid Blind Scans) ===",
  ];

  if (topProjects.length > 0) {
    lines.push(isZh ? "活跃项目与路径锚点：" : "Active projects & path anchors:");
    for (const p of topProjects) {
      const tag = p.pinned ? (isZh ? "[置顶]" : "[PIN]") : isZh ? "[热]" : "[HOT]";
      const partnerPart = p.partners.length > 0 ? ` · ${p.partners.slice(0, 2).join("/")}` : "";
      const topicPart = p.topic ? `（${p.topic.slice(0, 42)}）` : "";
      const keyFilePart =
        p.keyFiles.length > 0
          ? ` | ${isZh ? "核心文件" : "Key"}: ${p.keyFiles
              .slice(0, 2)
              .map((f) => {
                const rel = path.relative(p.root, f);
                return rel && !rel.startsWith("..") ? rel : path.basename(f);
              })
              .join(", ")}`
          : "";
      lines.push(`  - ${tag} ${p.label} -> ${p.root}${partnerPart}${topicPart}${keyFilePart}`);
    }
  }

  if (topScripts.length > 0) {
    lines.push(isZh ? "近期可复用脚本：" : "Recent reusable scripts:");
    for (const s of topScripts) {
      const scratchNote = s.inScratch ? (isZh ? " [临时待归档]" : " [scratch]") : "";
      lines.push(
        `  - ${s.label} -> ${s.path}${s.purpose ? ` (${s.purpose.slice(0, 40)})` : ""}${scratchNote}`,
      );
    }
  }

  if (topDecisions.length > 0) {
    lines.push(isZh ? "近期已拍板决策：" : "Recent confirmed decisions:");
    for (const d of topDecisions) {
      const who = d.partner || d.room;
      lines.push(`  - [${who}] ${d.decision.slice(0, 100)}`);
    }
  }

  return lines.join("\n");
}

export interface RecentChatSummary {
  roomId: string;
  name: string;
  kind: "direct" | "group";
  partner?: string;
  topic?: string;
  lastPreview?: string;
  updatedAt: string;
  isRunning?: boolean;
  squadProgress?: string;
}

/**
 * Canonical filter for primary user-visible conversations:
 * - Excludes deleted / archived rooms
 * - Excludes auto-spawned ephemeral squad sub-rooms (parentGroupId && !userInitiatedDirect)
 * - Deliberately ignores `pinned` status so pin-for-convenience never skews cross-chat relevance
 */
export function isPrimaryVisibleRoom(room: VirtualRoom): boolean {
  if (!room || room.deletedAt || room.archived) return false;
  if (isWorkflowSubRoom(room)) return false;
  const kind = room.kind || "direct";
  if (kind === "direct") {
    if (room.parentGroupId && !room.userInitiatedDirect) {
      return false;
    }
    const primary =
      room.personas.find((p) => p.id === room.primaryPersonaId) || room.personas[0];
    if (
      primary &&
      primary.inContacts !== true &&
      !room.userInitiatedDirect &&
      (primary.id.startsWith("persona_host_") ||
        (primary.systemPrompt || "").includes("<!-- tedcub:squad-delegate -->") ||
        (primary.systemPrompt || "").includes(WORKFLOW_STAGE_MARKER))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Builds a compact, recency-sorted (strictly by `updatedAt`, NEVER weighted by `pinned`)
 * directory of recent visible conversations for on-demand AI tool inspection (0 everyday token cost).
 */
export function buildRecentChatsSummary(
  rooms: VirtualRoom[],
  options?: {
    excludeRoomId?: string;
    limit?: number;
    runningRoomIds?: ReadonlySet<string>;
  },
): RecentChatSummary[] {
  const limit = Math.max(1, Math.min(15, options?.limit ?? 10));
  const excludeRoomId = options?.excludeRoomId;
  const runningRoomIds = options?.runningRoomIds;

  return rooms
    .filter((r) => {
      if (excludeRoomId && r.id === excludeRoomId) return false;
      return isPrimaryVisibleRoom(r);
    })
    .sort((a, b) => Date.parse(b.updatedAt || "") - Date.parse(a.updatedAt || ""))
    .slice(0, limit)
    .map((r) => {
      const kind: "direct" | "group" = r.kind === "group" ? "group" : "direct";
      const primaryPersona =
        r.personas.find((p) => p.id === r.primaryPersonaId) || r.personas[0];
      const partner =
        kind === "direct" && primaryPersona?.name && primaryPersona.name !== r.name
          ? primaryPersona.name
          : undefined;
      const topic = sanitizeHotTopic(r.latestTopicSummary);
      const rawPreview = (r.lastMessagePreview || "").replace(/\s+/g, " ").trim();
      const lastPreview = rawPreview ? rawPreview.slice(0, 60) : undefined;

      let squadProgress: string | undefined;
      if (kind === "group" && r.squadState?.nodes && r.squadState.nodes.length > 0) {
        const total = r.squadState.nodes.length;
        const done = r.squadState.nodes.filter((n) => n.status === "done").length;
        const running = r.squadState.nodes.filter((n) => n.status === "running").length;
        squadProgress = `${done}/${total} done${running > 0 ? `, ${running} running` : ""}`;
      }

      const isRunning = runningRoomIds?.has(r.id) || r.runState?.status === "running" || undefined;

      const entry: RecentChatSummary = {
        roomId: r.id,
        name: r.name,
        kind,
        updatedAt: r.updatedAt,
      };
      if (partner) entry.partner = partner;
      if (topic) entry.topic = topic;
      if (lastPreview) entry.lastPreview = lastPreview;
      if (isRunning) entry.isRunning = true;
      if (squadProgress) entry.squadProgress = squadProgress;
      return entry;
    });
}
