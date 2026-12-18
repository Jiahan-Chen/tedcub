import React, { useEffect, useState } from "react";
import {
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  Globe,
  Music,
} from "lucide-react";
import {
  hasValidBarePathBoundary,
  isNormalizedLocalFilePath,
  LOCAL_PATH_PREFIXES,
  LOCAL_PATH_PREFIX_REGEX_SOURCE,
  normalizeArtifactPath,
} from "../plugins/artifact-extractor";

const INLINE_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

export function getFileExt(rawPath: string): string {
  const trimmed = (rawPath || "").trim();
  if (trimmed.startsWith("/api/artifacts/raw")) {
    try {
      const qIndex = trimmed.indexOf("?");
      if (qIndex >= 0) {
        const params = new URLSearchParams(trimmed.slice(qIndex + 1));
        const innerPath = params.get("path");
        if (innerPath) return getFileExt(innerPath);
      }
    } catch {
      // fall through to standard path check
    }
  }
  const clean = trimmed.split(/[?#]/)[0].replace(/[\\/]+$/, "");
  const base = clean.split(/[\\/]/).pop() || "";
  const idx = base.lastIndexOf(".");
  if (idx <= 0 || idx === base.length - 1) return "";
  return base.slice(idx).toLowerCase();
}

export function isImageFilePath(pathOrUrl: string): boolean {
  const trimmed = (pathOrUrl || "").trim();
  if (!trimmed) return false;
  if (/^data:image\//i.test(trimmed)) return true;
  return INLINE_IMAGE_EXT_RE.test(getFileExt(trimmed));
}

export function resolveRelativeLocalPath(rawUrl: string, baseDir?: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || !baseDir) return trimmed;
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~/") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return trimmed;
  }
  const cleanBase = baseDir.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleanBase) return trimmed;

  const suffixMatch = /^([^?#]+)([?#].*)?$/.exec(trimmed);
  const relPart = (suffixMatch ? suffixMatch[1] : trimmed).replace(/\\/g, "/");
  const suffix = suffixMatch?.[2] || "";

  const baseSegments = cleanBase.split("/").filter(Boolean);
  const isAbsBase = cleanBase.startsWith("/");
  for (const seg of relPart.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (baseSegments.length > 1 || (baseSegments.length === 1 && !/^[a-zA-Z]:$/.test(baseSegments[0]))) {
        baseSegments.pop();
      }
    } else {
      baseSegments.push(seg);
    }
  }
  const resolved = `${isAbsBase ? "/" : ""}${baseSegments.join("/")}`;
  return `${resolved}${suffix}`;
}

export function resolveInlineImageUrl(
  rawSrcOrPath: string,
  options?: { alreadyNormalized?: boolean },
): string {
  const trimmed = (rawSrcOrPath || "").trim();
  if (!trimmed) return "";
  if (
    /^(https?:|data:image\/|blob:|\/api\/uploads\/|\/api\/artifacts\/raw)/i.test(trimmed)
  ) {
    return trimmed;
  }
  const norm = options?.alreadyNormalized ? trimmed : normalizeArtifactPath(trimmed);
  if (norm.startsWith("/api/uploads/") || norm.startsWith("/api/artifacts/raw")) {
    return norm;
  }
  return `/api/artifacts/raw?path=${encodeURIComponent(norm)}`;
}

export function resolveImageSrcSet(rawSrcSet: string, baseDir?: string): string {
  const trimmed = (rawSrcSet || "").trim();
  if (!trimmed) return "";
  return trimmed
    .split(",")
    .map((candidate) => {
      const part = candidate.trim();
      if (!part) return "";
      const [urlToken, ...rest] = part.split(/\s+/);
      const resolvedUrl = resolveRelativeLocalPath(urlToken, baseDir);
      const finalUrl = resolveInlineImageUrl(resolvedUrl);
      return rest.length > 0 ? `${finalUrl} ${rest.join(" ")}` : finalUrl;
    })
    .filter(Boolean)
    .join(", ");
}

export function getCleanFileName(
  rawPath: string,
  preferredLabel?: string,
  options?: { alreadyNormalized?: boolean },
): string {
  if (preferredLabel) {
    const trimmed = preferredLabel.trim();
    // If the label itself looks like a full/relative path or URL, strip directory segments
    if (
      trimmed &&
      !trimmed.startsWith("/") &&
      !trimmed.startsWith("~/") &&
      !trimmed.startsWith("file://") &&
      !trimmed.includes("/") &&
      !trimmed.includes("\\")
    ) {
      return trimmed;
    }
    if (trimmed) {
      const labelSource = trimmed.startsWith("file://")
        ? normalizeArtifactPath(trimmed)
        : trimmed;
      const base = labelSource.split(/[?#]/)[0].replace(/[\\/]+$/, "").split(/[\\/]/).pop();
      if (base) return base;
    }
  }
  const norm = options?.alreadyNormalized ? rawPath.trim() : normalizeArtifactPath(rawPath);
  const clean = norm.split(/[?#]/)[0].replace(/[\\/]+$/, "");
  const base = clean.split(/[\\/]/).pop() || clean;
  // Strip timestamp prefix on internal /api/uploads/<ts>_<rand>_<filename> if present
  if (rawPath.includes("/api/uploads/")) {
    const stripped = base.replace(/^\d{10,}_[a-z0-9]{4,}_/i, "");
    if (stripped) return stripped;
  }
  return base;
}

export function FileFormatIcon({
  pathOrName,
  onDark = false,
  className = "h-3.5 w-3.5 shrink-0",
}: {
  pathOrName: string;
  onDark?: boolean;
  className?: string;
}) {
  const ext = getFileExt(pathOrName);

  if (
    /^data:image\//i.test(pathOrName.trim()) ||
    /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(ext)
  ) {
    return (
      <FileImage
        className={`${className} ${onDark ? "text-emerald-100" : "text-emerald-600"}`}
      />
    );
  }
  if (/\.(mp4|mov|webm|m4v|mkv|avi|ogv)$/i.test(ext)) {
    return (
      <Film
        className={`${className} ${onDark ? "text-fuchsia-100" : "text-fuchsia-600"}`}
      />
    );
  }
  if (/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(ext)) {
    return (
      <Music
        className={`${className} ${onDark ? "text-cyan-100" : "text-cyan-600"}`}
      />
    );
  }
  if (/\.(xlsx?|csv|tsv)$/i.test(ext)) {
    return (
      <FileSpreadsheet
        className={`${className} ${onDark ? "text-teal-100" : "text-teal-600"}`}
      />
    );
  }
  if (/\.(html?)$/i.test(ext)) {
    return (
      <Globe
        className={`${className} ${onDark ? "text-white/90" : "text-blue-600"}`}
      />
    );
  }
  if (
    /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|swift|go|rs|java|kt|c|cpp|h|hpp|cs|php|sh|zsh|bash|json|jsonl|yaml|yml|toml|ini|conf|sql|css|scss|less|xml|plist|vue|svelte|astro|diff|patch)$/i.test(
      ext,
    )
  ) {
    return (
      <FileCode2
        className={`${className} ${onDark ? "text-violet-100" : "text-violet-600"}`}
      />
    );
  }
  if (/\.(zip|tar|gz|tgz|7z|rar|dmg|pkg)$/i.test(ext)) {
    return (
      <FileArchive
        className={`${className} ${onDark ? "text-amber-200" : "text-amber-600"}`}
      />
    );
  }
  if (!ext && pathOrName.includes("/")) {
    return (
      <Folder
        className={`${className} ${onDark ? "text-amber-200" : "text-amber-500"}`}
      />
    );
  }
  return (
    <FileText
      className={`${className} ${onDark ? "text-white/90" : "text-blue-600"}`}
    />
  );
}

/**
 * Clean hyperlink-like inline file trigger:
 * Displays ONLY `[format icon] + filename` (never exposes raw directory paths in the bubble),
 * and opens the file directly in the built-in right-side reader pane on click.
 */
export function InlineFileLink({
  targetPath,
  label,
  onDark = false,
  alreadyNormalized = false,
  onOpenArtifact,
}: {
  targetPath: string;
  label?: string;
  onDark?: boolean;
  alreadyNormalized?: boolean;
  onOpenArtifact: (path: string, label?: string) => void;
}) {
  const norm = alreadyNormalized ? targetPath.trim() : normalizeArtifactPath(targetPath);
  const displayName = getCleanFileName(norm, label, { alreadyNormalized: true });

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onOpenArtifact(norm, displayName);
      }}
      title={displayName}
      className={`inline-flex max-w-full cursor-pointer items-center gap-1 align-baseline font-medium underline underline-offset-[3px] transition ${
        onDark
          ? "text-white decoration-white/65 hover:text-blue-50 hover:decoration-white"
          : "inline-file-link text-blue-600 decoration-blue-300/80 hover:text-blue-800 hover:decoration-blue-500"
      }`}
    >
      <FileFormatIcon
        pathOrName={norm || displayName}
        onDark={onDark}
        className="h-3.5 w-3.5 shrink-0 self-center"
      />
      <span className="truncate">{displayName}</span>
    </button>
  );
}

/**
 * Adaptive inline image preview for chat reports & markdown tables:
 * - Renders local paths (`file://`, `/Users/...`, `~/...`, `/api/uploads/...`) directly via `/api/artifacts/raw`
 *   so users see report images immediately without clicking first.
 * - Preserves original aspect ratio (`object-contain`, `w-auto h-auto`) inside both table cells and prose blocks.
 * - Gracefully falls back to `InlineFileLink` if loading fails (e.g. file moved/deleted).
 */
export function InlineArtifactImage({
  targetPath,
  alt,
  label,
  inTable = false,
  onDark = false,
  alreadyNormalized = false,
  onOpenArtifact,
}: {
  targetPath: string;
  alt?: string;
  label?: string;
  inTable?: boolean;
  onDark?: boolean;
  alreadyNormalized?: boolean;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const trimmed = (targetPath || "").trim();
  const isExternal =
    /^https?:\/\//i.test(trimmed) ||
    /^data:image\//i.test(trimmed) ||
    /^blob:/i.test(trimmed);
  const norm = isExternal
    ? trimmed
    : alreadyNormalized
      ? trimmed
      : normalizeArtifactPath(trimmed);
  const resolvedSrc = isExternal
    ? resolveInlineImageUrl(trimmed)
    : resolveInlineImageUrl(norm, { alreadyNormalized: true });
  const fallbackName = isExternal
    ? ""
    : getCleanFileName(norm, undefined, { alreadyNormalized: true });
  const captionText = (label || alt || fallbackName || "").trim();

  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    setLoadError(false);
  }, [resolvedSrc]);

  if (!resolvedSrc) return null;

  if (loadError) {
    if (!isExternal && onOpenArtifact) {
      return (
        <InlineFileLink
          targetPath={norm}
          alreadyNormalized
          label={captionText || fallbackName}
          onDark={onDark}
          onOpenArtifact={onOpenArtifact}
        />
      );
    }
    return (
      <span
        className={`inline-flex items-center gap-1 text-xs ${
          onDark ? "text-white/80" : "text-slate-500"
        }`}
      >
        <FileImage className="h-3.5 w-3.5 shrink-0 opacity-75" />
        <span className="truncate">{captionText || trimmed}</span>
      </span>
    );
  }

  const isPreviewableExternalImage =
    isExternal &&
    (/^data:image\//i.test(trimmed) ||
      (/^https?:\/\//i.test(trimmed) && isImageFilePath(trimmed)));
  const canOpenDrawer = Boolean(
    onOpenArtifact && (!isExternal || isPreviewableExternalImage),
  );
  const frameClass = inTable
    ? "chat-inline-image-frame chat-inline-image-frame--table inline-flex max-w-[116px] flex-col items-start gap-1 align-top"
    : "chat-inline-image-frame my-1 inline-flex max-w-[144px] flex-col items-start gap-1 align-top";
  const imgClass = inTable
    ? "chat-inline-image-img block h-auto max-h-16 w-auto max-w-[112px] rounded-md border border-slate-200/85 bg-white/90 object-contain shadow-2xs transition duration-150 group-hover/img:border-blue-300/90 group-hover/img:opacity-90"
    : "chat-inline-image-img block h-auto max-h-20 w-auto max-w-[140px] rounded-lg border border-slate-200/85 bg-white/90 object-contain shadow-[0_1px_2px_rgba(15,23,42,0.06)] transition duration-150 group-hover/img:border-blue-300/90 group-hover/img:opacity-90 group-hover/img:shadow-xs";
  const captionLabel = /^data:image\//i.test(captionText)
    ? "Image"
    : captionText;

  const imageElement = (
    <img
      src={resolvedSrc}
      alt={captionLabel || "image"}
      loading="lazy"
      decoding="async"
      onError={() => setLoadError(true)}
      className={imgClass}
    />
  );

  return (
    <span className={frameClass}>
      {canOpenDrawer ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenArtifact!(norm, captionLabel || fallbackName || undefined);
          }}
          title={captionLabel || fallbackName || "Click to preview"}
          className="group/img block max-w-full cursor-pointer text-left outline-none"
        >
          {imageElement}
        </button>
      ) : isExternal && /^https?:\/\//i.test(resolvedSrc) ? (
        <a
          href={resolvedSrc}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          title={captionLabel || resolvedSrc}
          className="group/img block max-w-full"
        >
          {imageElement}
        </a>
      ) : (
        <span className="block max-w-full">{imageElement}</span>
      )}
      {captionLabel && (
        <span
          className={`chat-inline-image-caption inline-flex items-center gap-1 truncate text-[11px] leading-tight ${
            inTable ? "max-w-[112px]" : "max-w-[140px]"
          } ${onDark ? "text-white/80" : "text-slate-500"}`}
          title={captionLabel}
        >
          <FileImage className="h-3 w-3 shrink-0 opacity-75" />
          <span className="truncate">{captionLabel}</span>
        </span>
      )}
    </span>
  );
}

const WINDOWS_DRIVE_SCAN_RE = /[A-Za-z]:(?:\\|\/(?!\/))/;

const BARE_LOCAL_PATH_PROSE_RE = new RegExp(
  "(https?:\\/\\/[^\\s<>()]+)|((?:file:\\/\\/\\/|\\/api\\/uploads\\/|" +
    LOCAL_PATH_PREFIX_REGEX_SOURCE +
    ")[^\\s`\"'()<>，。；：、！？\\]】]+)",
  "g",
);

const BARE_LOCAL_PATH_REWRITE_RE = new RegExp(
  "(!?\\[[^\\]]*\\]\\([^)\\n]+\\)|(`+)[^\\n]*?\\2|https?:\\/\\/[^\\s<>()]+)|((?:file:\\/\\/\\/|\\/api\\/uploads\\/|" +
    LOCAL_PATH_PREFIX_REGEX_SOURCE +
    ")[^\\s`\"'()<>，。；：、！？\\]】]+)",
  "g",
);

export interface BareLocalPathToken {
  type: "text" | "link";
  value: string;
  href?: string;
}

function mightContainBareLocalPath(rawText: string): boolean {
  if (
    rawText.includes("file://") ||
    rawText.includes("/api/uploads/") ||
    LOCAL_PATH_PREFIXES.some((prefix) => rawText.includes(prefix))
  ) {
    return true;
  }
  return WINDOWS_DRIVE_SCAN_RE.test(rawText);
}

function formatBareLocalPathHref(norm: string): string {
  if (norm.startsWith("/api/uploads/")) return norm;
  if (/^[a-zA-Z]:[\\/]/.test(norm)) {
    return `file:///${encodeURI(norm.replace(/\\/g, "/"))}`;
  }
  return `file://${encodeURI(norm)}`;
}

/**
 * Splits a plain Markdown text node into alternating text and local-file link tokens.
 * Returns `null` when no bare local file path is matched.
 */
export function splitTextWithBareLocalPaths(text: string): BareLocalPathToken[] | null {
  if (!text || !mightContainBareLocalPath(text)) {
    return null;
  }

  BARE_LOCAL_PATH_PROSE_RE.lastIndex = 0;
  const tokens: BareLocalPathToken[] = [];
  let lastIdx = 0;
  let matchedAny = false;
  let match: RegExpExecArray | null;

  while ((match = BARE_LOCAL_PATH_PROSE_RE.exec(text)) !== null) {
    const protectedUrl = match[1];
    const barePath = match[2];
    if (protectedUrl || !barePath) continue;
    if (!hasValidBarePathBoundary(text, match.index, barePath)) continue;

    const trimmedMatch = /^(.+?)([.,;:!?)'"\]}>*~]+)?$/.exec(barePath);
    const candidate = trimmedMatch ? trimmedMatch[1] : barePath;
    const trailing = trimmedMatch?.[2] || "";

    const norm = normalizeArtifactPath(candidate);
    if (!norm || !isNormalizedLocalFilePath(norm)) continue;

    matchedAny = true;
    if (match.index > lastIdx) {
      tokens.push({ type: "text", value: text.slice(lastIdx, match.index) });
    }
    tokens.push({
      type: "link",
      value: getCleanFileName(norm, undefined, { alreadyNormalized: true }),
      href: formatBareLocalPathHref(norm),
    });
    if (trailing) {
      tokens.push({ type: "text", value: trailing });
    }
    lastIdx = match.index + match[0].length;
  }

  if (!matchedAny) return null;
  if (lastIdx < text.length) {
    tokens.push({ type: "text", value: text.slice(lastIdx) });
  }
  return tokens;
}

function rewriteBareLocalPathsInProseLine(line: string): string {
  if (!line || !mightContainBareLocalPath(line)) {
    return line;
  }

  BARE_LOCAL_PATH_REWRITE_RE.lastIndex = 0;
  return line.replace(
    BARE_LOCAL_PATH_REWRITE_RE,
    (
      full,
      protectedToken: string | undefined,
      _backtickFence: string | undefined,
      barePath: string | undefined,
      offset: number,
      source: string,
    ) => {
      if (protectedToken) return protectedToken;
      if (!barePath) return full;
      if (!hasValidBarePathBoundary(source, offset, barePath)) {
        return full;
      }

      // Trim trailing punctuation or markdown emphasis delimiters stuck to the path
      const trimmedMatch = /^(.+?)([.,;:!?)'"\]}>*~]+)?$/.exec(barePath);
      const candidate = trimmedMatch ? trimmedMatch[1] : barePath;
      const trailing = trimmedMatch?.[2] || "";

      const norm = normalizeArtifactPath(candidate);
      if (!norm || !isNormalizedLocalFilePath(norm)) {
        return full;
      }
      const cleanName = getCleanFileName(norm, undefined, { alreadyNormalized: true });
      return `[${cleanName}](${formatBareLocalPathHref(norm)})${trailing}`;
    },
  );
}

/**
 * Converts bare local paths (`~/...`, `/Users/...`, `/home/...`, `/run/media/...`, `/tmp/...`, `file:///...`)
 * outside fenced code blocks (backtick or tilde, closed or unclosed) and indented code blocks
 * into clean Markdown `[filename](file:///...)` links so raw system paths never clutter chat text.
 */
export function rewriteBareLocalPathsForDisplay(rawText: string): string {
  if (!rawText || !mightContainBareLocalPath(rawText)) {
    return rawText;
  }

  const lines = rawText.split("\n");
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inIndentedCode = false;
  let prevBlank = true;

  const out = lines.map((line) => {
    if (inFence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
      }
      prevBlank = false;
      return line;
    }

    const isBlank = /^[ \t]*\r?$/.test(line);
    if (isBlank) {
      prevBlank = true;
      return line;
    }

    const isIndented = /^(?: {4}|\t)/.test(line);
    if ((inIndentedCode || prevBlank) && isIndented) {
      inIndentedCode = true;
      prevBlank = false;
      return line;
    }
    inIndentedCode = false;

    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2];
      // Backtick info strings cannot contain backticks (CommonMark §4.5)
      if (marker[0] !== "`" || !info.includes("`")) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        prevBlank = false;
        return line;
      }
    }

    prevBlank = false;
    // Skip reference link definitions (`[id]: url`)
    if (/^ {0,3}\[[^\]]+\]:[ \t]/.test(line)) {
      return line;
    }
    return rewriteBareLocalPathsInProseLine(line);
  });

  return out.join("\n");
}
