import type { ChatMessage } from "../api";

export interface ExtractedArtifact {
  /** Path or /api/uploads/... URL used for preview & reveal */
  path: string;
  label: string;
  ext: string;
  source: "attachment" | "markdown-link" | "text-path" | "tool-step";
}

export interface RoomMediaItem {
  path: string;
  label: string;
  kind: "image" | "video";
  segmentId?: string;
}

const IMAGE_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif",
]);

const VIDEO_MEDIA_EXTS = new Set([
  ".mp4", ".mov", ".webm", ".m4v", ".mkv", ".avi", ".ogv",
]);

export function classifyPreviewableMediaKind(pathOrUrl: string): "image" | "video" | null {
  const clean = pathOrUrl.trim();
  if (!clean) return null;
  if (/^data:image\//i.test(clean)) return "image";
  const ext = getExt(clean);
  if (IMAGE_MEDIA_EXTS.has(ext)) return "image";
  if (VIDEO_MEDIA_EXTS.has(ext)) return "video";
  return null;
}

export function normalizeMediaMatchKey(raw: string): string {
  const trimmed = raw.trim();
  if (/^data:image\//i.test(trimmed)) return trimmed;
  return normalizeArtifactPath(trimmed).replace(/\\/g, "/").toLowerCase();
}

const KNOWN_FILE_EXTS = new Set([
  ".md", ".markdown", ".mdx", ".html", ".htm",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif",
  ".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".rtf",
  ".json", ".jsonl", ".csv", ".tsv", ".txt", ".log", ".srt", ".vtt", ".ass", ".ssa", ".lrc", ".sub",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rb", ".swift", ".go", ".rs", ".java", ".kt", ".c", ".cpp", ".h", ".hpp", ".cs", ".php",
  ".sh", ".zsh", ".bash", ".sql", ".css", ".scss", ".less", ".xml", ".plist", ".yaml", ".yml", ".toml", ".ini", ".conf",
  ".vue", ".svelte", ".astro", ".diff", ".patch",
  ".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".dmg", ".pkg",
  ".mp4", ".mov", ".webm", ".m4v", ".mkv", ".avi", ".ogv",
  ".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac",
]);

function getExt(p: string): string {
  const clean = p.split(/[?#]/)[0];
  const base = clean.split(/[\\/]/).pop() || "";
  const idx = base.lastIndexOf(".");
  if (idx <= 0 || idx === base.length - 1) return "";
  return base.slice(idx).toLowerCase();
}

function getBaseName(p: string): string {
  const clean = p.split(/[?#]/)[0].replace(/[\\/]+$/, "");
  return clean.split(/[\\/]/).pop() || clean;
}

export const LOCAL_PATH_PREFIXES = [
  "~/",
  "/Users/",
  "/home/",
  "/run/media/",
  "/mnt/",
  "/media/",
  "/opt/",
  "/srv/",
  "/root/",
  "/data/",
  "/tmp/",
  "/private/tmp/",
  "/var/",
] as const;

const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:(?:\\|\/(?!\/))/;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const LOCAL_PATH_PREFIX_REGEX_SOURCE = [
  ...[...LOCAL_PATH_PREFIXES].sort((a, b) => b.length - a.length).map(escapeRegexLiteral),
  "[A-Za-z]:(?:\\\\|\\/(?!\\/))",
].join("|");

function stripLineAnchor(p: string): string {
  return p.replace(/#L\d+(-L\d+)?$/i, "").replace(/:\d+(:\d+)?$/, "");
}

function safeDecodePath(raw: string): string {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function hasValidBarePathBoundary(
  source: string,
  index: number,
  candidate: string,
): boolean {
  if (index <= 0) return true;
  const prev = source[index - 1];
  if (/^[A-Za-z]:/.test(candidate)) {
    return !/[A-Za-z0-9_.:/\-]/.test(prev);
  }
  if (candidate.startsWith("file:///")) {
    return !/[A-Za-z0-9_.\-/]/.test(prev);
  }
  return !/[A-Za-z0-9_.\-/~]/.test(prev);
}

function matchesLocalPathPrefix(s: string): boolean {
  if (!s || /[\r\n]/.test(s)) return false;
  if (/^https?:\/\//i.test(s) || /^mailto:/i.test(s) || s.startsWith("//")) return false;
  if (LOCAL_PATH_PREFIXES.some((prefix) => s.startsWith(prefix))) {
    return true;
  }
  return WINDOWS_DRIVE_PREFIX_RE.test(s);
}

export function hasLocalPathPrefix(raw: string): boolean {
  const s = raw.trim();
  if (!s || /[\r\n]/.test(s)) return false;
  if (/^https?:\/\//i.test(s) || /^mailto:/i.test(s) || s.startsWith("//")) return false;
  return matchesLocalPathPrefix(safeDecodePath(s));
}

export function isNormalizedLocalFilePath(norm: string): boolean {
  const s = norm.trim();
  if (!s || /[\r\n]/.test(s) || s.length > 1024) return false;
  if (s.startsWith("/api/uploads/")) return true;
  const stripped = stripLineAnchor(s);
  if (matchesLocalPathPrefix(stripped)) {
    const ext = getExt(stripped);
    return Boolean(ext && KNOWN_FILE_EXTS.has(ext));
  }
  return false;
}

export function isLikelyLocalFilePath(raw: string): boolean {
  const s = raw.trim();
  if (!s || /[\r\n]/.test(s)) return false;
  if (/^https?:\/\//i.test(s) || /^mailto:/i.test(s) || s.startsWith("//")) return false;
  if (s.startsWith("file://")) return s.length <= 2048;
  return isNormalizedLocalFilePath(safeDecodePath(s));
}

export function normalizeArtifactPath(raw: string): string {
  let s = raw.trim().replace(/^["'`(<【「]+/, "").replace(/["'`)>】」。，,.;:]+$/, "");
  if (!s) return "";
  if (s.startsWith("file://")) {
    s = safeDecodePath(s.replace(/^file:\/\//, ""));
    if (/^\/[a-zA-Z]:[\\/]/.test(s)) {
      s = s.slice(1);
    }
  } else if (!/^https?:\/\//i.test(s) && !/^mailto:/i.test(s) && !s.startsWith("//")) {
    const decoded = safeDecodePath(s);
    if (matchesLocalPathPrefix(decoded)) {
      s = decoded;
    }
  }
  // Strip optional :line or #L12 suffix
  s = stripLineAnchor(s);
  return s.trim();
}

function isInternalNoisyArtifactPath(norm: string, source: ExtractedArtifact["source"]): boolean {
  const lower = norm.replace(/\\/g, "/").toLowerCase();
  if (lower.includes("/.system_generated/") || lower.includes("/node_modules/")) {
    return true;
  }
  const isExplicitMediaLink =
    source === "markdown-link" && classifyPreviewableMediaKind(norm) !== null;
  if (
    !isExplicitMediaLink &&
    (lower.includes("/.gemini/antigravity/brain/") || lower.includes("/.tedcub/"))
  ) {
    return true;
  }
  if (source === "tool-step") {
    if (
      lower.startsWith("/tmp/") ||
      lower.startsWith("/private/tmp/") ||
      lower.startsWith("/var/folders/") ||
      lower.includes("/appdata/local/temp/")
    ) {
      return true;
    }
    const base = getBaseName(norm).toLowerCase();
    if (base === "output.txt" || base === "transcript.jsonl" || base === "transcript_full.jsonl") {
      return true;
    }
  }
  return false;
}

export function extractArtifactsFromMessage(
  msg: ChatMessage,
  options?: { includeToolSteps?: boolean },
): ExtractedArtifact[] {
  const includeToolSteps = options?.includeToolSteps ?? true;
  const found: ExtractedArtifact[] = [];
  const seen = new Set<string>();

  const pushNormalized = (
    norm: string,
    source: ExtractedArtifact["source"],
    labelOverride?: string,
  ) => {
    if (!norm) return;
    if (source !== "attachment" && isInternalNoisyArtifactPath(norm, source)) return;
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({
      path: norm,
      label: labelOverride || getBaseName(norm),
      ext: getExt(norm),
      source,
    });
  };

  const push = (rawPath: string, source: ExtractedArtifact["source"], labelOverride?: string) => {
    pushNormalized(normalizeArtifactPath(rawPath), source, labelOverride);
  };

  // 1. Message attachments
  if (msg.attachments) {
    for (const att of msg.attachments) {
      if (att.kind === "folder") continue;
      const target = att.localPath || att.url;
      if (target) {
        push(target, "attachment", att.name);
      }
    }
  }

  const text = msg.content || "";

  // 2. Markdown image & file:// links: ![alt](path) and [label](file:///path/to/file.md)
  const mdImageRe = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdImageRe.exec(text)) !== null) {
    const rawTarget = m[2].trim();
    if (/^https?:\/\//i.test(rawTarget)) {
      if (classifyPreviewableMediaKind(rawTarget) === "image") {
        const key = rawTarget.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          found.push({
            path: rawTarget,
            label: m[1].trim() || getBaseName(rawTarget),
            ext: getExt(rawTarget),
            source: "markdown-link",
          });
        }
      }
      continue;
    }
    const norm = normalizeArtifactPath(rawTarget);
    if (norm && (isNormalizedLocalFilePath(norm) || classifyPreviewableMediaKind(norm) !== null)) {
      pushNormalized(norm, "markdown-link", m[1].trim() || getBaseName(norm));
    }
  }

  const mdLinkRe = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  while ((m = mdLinkRe.exec(text)) !== null) {
    if (m.index > 0 && text[m.index - 1] === "!") continue;
    const rawTarget = m[2].trim();
    if (!rawTarget.startsWith("file://") && !isLikelyLocalFilePath(rawTarget)) {
      continue;
    }
    const norm = normalizeArtifactPath(rawTarget);
    if (norm) pushNormalized(norm, "markdown-link", m[1] || getBaseName(norm));
  }

  // 3. Inline backtick paths or plain absolute paths (/Users/..., /home/..., C:\..., ~/...)
  const pathRe = new RegExp(
    "`([^`\\n]+)`|(?:https?:\\/\\/[^\\s`\"'()<>，。；：、！？\\]】]+)|((?:file:\\/\\/\\/|" +
      LOCAL_PATH_PREFIX_REGEX_SOURCE +
      ")[^\\s`\"'()<>，。；：、！？\\]】]+)",
    "g",
  );
  while ((m = pathRe.exec(text)) !== null) {
    const candidate = (m[1] || m[2] || "").trim();
    if (!candidate) continue;
    if (!m[1] && !hasValidBarePathBoundary(text, m.index, candidate)) {
      continue;
    }
    const norm = normalizeArtifactPath(candidate);
    if (norm && isNormalizedLocalFilePath(norm)) {
      pushNormalized(norm, "text-path");
    }
  }

  // 4. Tool step details (e.g. write_file / edit_file / read_file output paths)
  // Skip ephemeral OS scratch paths so transient CLI test files don't pollute artifact chips.
  if (includeToolSteps && msg.meta?.steps) {
    for (const step of msg.meta.steps) {
      if (step.kind !== "tool") continue;
      const hay = `${step.detail || ""} ${step.outputPreview || ""}`;
      const stepPathRe = new RegExp(
        "(?:https?:\\/\\/[^\\s`\"'()<>，。；：、！？\\]】]+)|((?:file:\\/\\/\\/|" +
          LOCAL_PATH_PREFIX_REGEX_SOURCE +
          ")[^\\s`\"'()<>，。；：、！？\\]】]+)",
        "g",
      );
      while ((m = stepPathRe.exec(hay)) !== null) {
        const candidate = (m[1] || "").trim();
        if (!candidate) continue;
        if (!hasValidBarePathBoundary(hay, m.index, candidate)) {
          continue;
        }
        const norm = normalizeArtifactPath(candidate);
        const lowerNorm = norm.replace(/\\/g, "/").toLowerCase();
        if (
          lowerNorm.startsWith("/tmp/") ||
          lowerNorm.startsWith("/private/tmp/") ||
          lowerNorm.startsWith("/var/folders/") ||
          lowerNorm.includes("/appdata/local/temp/")
        ) {
          continue;
        }
        if (norm && isNormalizedLocalFilePath(norm)) {
          pushNormalized(norm, "tool-step");
        }
      }
    }
  }

  return found;
}

const SKIP_MEDIA_MESSAGE_KINDS = new Set([
  "rollover_notice",
  "group_origin_context",
  "client_notice",
]);

/**
 * Extract ordered, deduplicated image & video items from currently loaded room messages.
 * Strictly ignores `tool-step` background logs and system notices so only real chat media appears.
 */
export function extractRoomMediaSequence(messages: ChatMessage[]): RoomMediaItem[] {
  const items: RoomMediaItem[] = [];
  const seen = new Set<string>();

  for (const msg of messages) {
    if (msg.meta?.kind && SKIP_MEDIA_MESSAGE_KINDS.has(msg.meta.kind)) continue;
    const arts = extractArtifactsFromMessage(msg, { includeToolSteps: false });
    for (const art of arts) {
      const kind = classifyPreviewableMediaKind(art.path);
      if (!kind) continue;
      const key = normalizeMediaMatchKey(art.path);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push({
        path: art.path,
        label: art.label,
        kind,
        segmentId: msg.segmentId,
      });
    }
  }

  return items;
}

/**
 * Bound the navigable media list to the active segment and a sliding window centered on `currentPath`
 * (default max 16 items) so switching stays strictly within the current chat topic and never runs wild.
 */
export function sliceRoomMediaWindow(
  items: RoomMediaItem[],
  currentPath: string,
  maxWindow = 16,
): { items: RoomMediaItem[]; currentIndex: number } {
  if (items.length === 0) return { items: [], currentIndex: -1 };
  const targetKey = normalizeMediaMatchKey(currentPath);
  const rawMatch = items.find((item) => normalizeMediaMatchKey(item.path) === targetKey);
  if (!rawMatch) return { items: [], currentIndex: -1 };
  const scopedItems = rawMatch.segmentId
    ? items.filter((item) => item.segmentId === rawMatch.segmentId)
    : items;
  const fullIndex = scopedItems.findIndex(
    (item) => normalizeMediaMatchKey(item.path) === targetKey,
  );
  if (fullIndex === -1) return { items: [], currentIndex: -1 };
  if (scopedItems.length <= maxWindow) {
    return { items: scopedItems, currentIndex: fullIndex };
  }
  const half = Math.floor(maxWindow / 2);
  let start = Math.max(0, fullIndex - half);
  let end = start + maxWindow;
  if (end > scopedItems.length) {
    end = scopedItems.length;
    start = Math.max(0, end - maxWindow);
  }
  return {
    items: scopedItems.slice(start, end),
    currentIndex: fullIndex - start,
  };
}
