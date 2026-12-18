import React, { useContext, useMemo, useState } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { Check, Copy, ExternalLink, FileImage } from "lucide-react";
import {
  hasLocalPathPrefix,
  isLikelyLocalFilePath,
  normalizeArtifactPath,
} from "../plugins/artifact-extractor";
import { shellBridge } from "../shell-bridge";
import {
  InlineArtifactImage,
  InlineFileLink,
  isImageFilePath,
  resolveImageSrcSet,
  resolveInlineImageUrl,
  resolveRelativeLocalPath,
  splitTextWithBareLocalPaths,
} from "../utils/file-link";
import { splitStreamTokens } from "../utils/streaming-motion";

const InTableContext = React.createContext(false);
const InLinkContext = React.createContext(false);
const InPreContext = React.createContext(false);

function isAllowedApiAssetUrl(url: string): boolean {
  return (
    url.startsWith("/api/uploads/") ||
    url === "/api/artifacts/raw" ||
    url.startsWith("/api/artifacts/raw?") ||
    url.startsWith("/api/artifacts/raw#")
  );
}

function safeMarkdownUrlTransform(url: string): string {
  const trimmed = (url || "").trim();
  if (
    trimmed.startsWith("file://") ||
    isAllowedApiAssetUrl(trimmed) ||
    hasLocalPathPrefix(trimmed) ||
    isLikelyLocalFilePath(trimmed)
  ) {
    return trimmed;
  }
  return defaultUrlTransform(trimmed);
}

function hasImageDescendant(node: React.ReactNode): boolean {
  if (!node) return false;
  if (Array.isArray(node)) return node.some(hasImageDescendant);
  if (React.isValidElement<{ children?: React.ReactNode; src?: string }>(node)) {
    if (
      node.type === "img" ||
      node.type === InlineArtifactImage ||
      node.type === MarkdownImage ||
      node.type === DocumentImage ||
      typeof node.props.src === "string"
    ) {
      return true;
    }
    return hasImageDescendant(node.props.children);
  }
  return false;
}

function extractNodePlainText(node: React.ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodePlainText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodePlainText(node.props.children);
  }
  return "";
}

function CodeBlock({
  className,
  children,
  softWrap = false,
}: {
  className?: string;
  children?: React.ReactNode;
  softWrap?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const langMatch = /language-([\w-]+)/.exec(className || "");
  const language = langMatch?.[1] || "";

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(extractNodePlainText(children));
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard denial
    }
  };

  return (
    <div className="my-2.5 max-w-full min-w-0 overflow-hidden rounded-xl border border-slate-200/80 bg-slate-50/90 text-slate-800">
      <div className="flex items-center justify-between border-b border-slate-200/70 bg-slate-100/70 px-3 py-1.5 text-[11px] text-slate-500">
        <span className="truncate font-mono uppercase tracking-wide">{language || "code"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-slate-500 transition hover:bg-white hover:text-slate-800"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre
        className={`max-w-full p-3 text-xs leading-relaxed ${
          softWrap
            ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere] overflow-x-hidden"
            : "overflow-x-auto"
        }`}
      >
        <code
          className={`${className || ""} ${
            softWrap ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : ""
          }`}
        >
          {children}
        </code>
      </pre>
    </div>
  );
}

const FADE_SKIP_TAGS = new Set(["pre", "code", "a", "svg", "math", "script", "style"]);

interface HastNodeLike {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNodeLike[];
}

const STREAM_FADE_TAIL_CHARS = 32;

/**
 * Rehype plugin used strictly while streaming: keeps prefix text as plain nodes
 * and only splits the trailing ~32 chars into soft-fading inline spans,
 * preventing O(N) animated DOM span churn inside long streaming paragraphs.
 */
function rehypeStreamTokenFade() {
  return (tree: HastNodeLike) => {
    let totalChars = 0;
    const countChars = (node: HastNodeLike) => {
      if (!node.children || node.children.length === 0) return;
      if (node.type === "element" && node.tagName && FADE_SKIP_TAGS.has(node.tagName)) return;
      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          totalChars += child.value.length;
        } else {
          countChars(child);
        }
      }
    };
    countChars(tree);

    const tailCutoff = Math.max(0, totalChars - STREAM_FADE_TAIL_CHARS);
    let cursor = 0;

    const visit = (node: HastNodeLike) => {
      if (!node.children || node.children.length === 0) return;
      if (node.type === "element" && node.tagName && FADE_SKIP_TAGS.has(node.tagName)) {
        return;
      }

      const nextChildren: HastNodeLike[] = [];
      let changed = false;

      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          const start = cursor;
          const end = start + child.value.length;
          cursor = end;

          if (end <= tailCutoff || !child.value.trim()) {
            nextChildren.push(child);
            continue;
          }

          changed = true;
          const localCut = Math.max(0, tailCutoff - start);
          if (localCut > 0) {
            nextChildren.push({ type: "text", value: child.value.slice(0, localCut) });
          }
          for (const token of splitStreamTokens(child.value.slice(localCut))) {
            if (!token.trim()) {
              nextChildren.push({ type: "text", value: token });
            } else {
              nextChildren.push({
                type: "element",
                tagName: "span",
                properties: { className: ["stream-token-fade"] },
                children: [{ type: "text", value: token }],
              });
            }
          }
        } else {
          visit(child);
          nextChildren.push(child);
        }
      }

      if (changed) {
        node.children = nextChildren;
      }
    };

    visit(tree);
  };
}

/**
 * Splits streaming markdown on blank-line block boundaries outside fenced code blocks,
 * keeping loose lists and blockquotes intact so completed blocks stay memoized (O(1) per frame).
 */
function splitStreamingMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return [];
  if (/^\[[^\]]+\]:\s/m.test(markdown)) return [markdown];

  const lines = markdown.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let sawBlankSinceContent = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        if (sawBlankSinceContent && current.length > 0) {
          blocks.push(current.join("\n"));
          current = [];
          sawBlankSinceContent = false;
        }
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      current.push(line);
      continue;
    }

    if (inFence) {
      current.push(line);
      continue;
    }

    if (line.trim() === "") {
      if (current.length > 0) {
        sawBlankSinceContent = true;
      }
      continue;
    }

    if (sawBlankSinceContent && current.length > 0) {
      const isContinuation = /^ {0,3}(?:[-*+]|\d+[.)]|>)\s/.test(line);
      if (!isContinuation) {
        blocks.push(current.join("\n"));
        current = [];
      } else {
        current.push("");
      }
      sawBlankSinceContent = false;
    }

    current.push(line);
  }

  if (current.length > 0) {
    blocks.push(current.join("\n"));
  }

  return blocks.length > 0 ? blocks : [markdown];
}

const BARE_PATH_HAST_SKIP_TAGS = new Set([
  "a",
  "button",
  "code",
  "img",
  "input",
  "kbd",
  "math",
  "option",
  "pre",
  "samp",
  "script",
  "select",
  "style",
  "svg",
  "textarea",
  "var",
]);

/**
 * Converts bare local file paths inside HAST prose text nodes only, after HTML
 * parsing/sanitization when `allowHtml` is enabled. Skipping `a`, `code`, `pre`,
 * and non-prose ancestors ensures neither fenced/indented/inline code nor HTML
 * anchors like `<a href="...">/home/u/a.md</a>` are mutated.
 */
function rehypeBareLocalPaths() {
  return (tree: HastNodeLike) => {
    const visit = (node: HastNodeLike) => {
      if (!node.children || node.children.length === 0) return;
      if (
        node.type === "element" &&
        node.tagName &&
        BARE_PATH_HAST_SKIP_TAGS.has(node.tagName.toLowerCase())
      ) {
        return;
      }

      const nextChildren: HastNodeLike[] = [];
      let changed = false;

      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          const tokens = splitTextWithBareLocalPaths(child.value);
          if (tokens) {
            changed = true;
            for (const token of tokens) {
              if (token.type === "link" && token.href) {
                nextChildren.push({
                  type: "element",
                  tagName: "a",
                  properties: { href: token.href },
                  children: [{ type: "text", value: token.value }],
                });
              } else if (token.value) {
                nextChildren.push({ type: "text", value: token.value });
              }
            }
            continue;
          }
        }
        visit(child);
        nextChildren.push(child);
      }

      if (changed) {
        node.children = nextChildren;
      }
    };

    visit(tree);
  };
}

const STATIC_REHYPE_PLUGINS = [[rehypeHighlight, { detect: false, ignoreMissing: true }]] as never;
const STATIC_REHYPE_PLUGINS_WITH_LOCAL_PATHS = [
  rehypeBareLocalPaths,
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
] as never;

interface MdastNodeLike {
  type: string;
  value?: string;
  children?: MdastNodeLike[];
}

const CJK_BOLD_FALLBACK_RE = /\*\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*\*/g;
const MDAST_SKIP_TYPES = new Set(["code", "inlineCode", "html", "strong"]);

/**
 * CommonMark refuses to parse `**...**` when flanked by CJK text + full-width punctuation
 * (e.g. `**「阅读原文」**已真实键入`, `轮**“YouTube”**`). This lightweight MDAST pass upgrades
 * leftover unparsed `**...**` inside text nodes without injecting zero-width chars or raw HTML.
 */
function remarkCjkBoldFallback() {
  return (tree: MdastNodeLike) => {
    const visit = (node: MdastNodeLike) => {
      if (!node.children || node.children.length === 0) return;
      if (MDAST_SKIP_TYPES.has(node.type)) return;

      const nextChildren: MdastNodeLike[] = [];
      let changed = false;

      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string" && child.value.includes("**")) {
          CJK_BOLD_FALLBACK_RE.lastIndex = 0;
          let lastIdx = 0;
          let match: RegExpExecArray | null;
          let matchedInNode = false;

          while ((match = CJK_BOLD_FALLBACK_RE.exec(child.value)) !== null) {
            matchedInNode = true;
            changed = true;
            if (match.index > lastIdx) {
              nextChildren.push({ type: "text", value: child.value.slice(lastIdx, match.index) });
            }
            nextChildren.push({
              type: "strong",
              children: [{ type: "text", value: match[1] }],
            });
            lastIdx = match.index + match[0].length;
          }

          if (matchedInNode) {
            if (lastIdx < child.value.length) {
              nextChildren.push({ type: "text", value: child.value.slice(lastIdx) });
            }
            continue;
          }
        }
        visit(child);
        nextChildren.push(child);
      }

      if (changed) {
        node.children = nextChildren;
      }
    };

    visit(tree);
  };
}

/**
 * Preserves single `\n` line breaks inside user chat bubbles (like `whitespace-pre-wrap`)
 * while still supporting full GFM Markdown blocks, headings, lists, and code fences.
 */
function remarkPreserveLineBreaks() {
  return (tree: MdastNodeLike) => {
    const visit = (node: MdastNodeLike) => {
      if (!node.children || node.children.length === 0) return;
      if (node.type === "code" || node.type === "inlineCode" || node.type === "html") return;

      const nextChildren: MdastNodeLike[] = [];
      let changed = false;

      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string" && child.value.includes("\n")) {
          const parts = child.value.split("\n");
          changed = true;
          parts.forEach((part, idx) => {
            if (part.length > 0) {
              nextChildren.push({ type: "text", value: part });
            }
            if (idx < parts.length - 1) {
              nextChildren.push({ type: "break" });
            }
          });
          continue;
        }
        visit(child);
        nextChildren.push(child);
      }

      if (changed) {
        node.children = nextChildren;
      }
    };

    visit(tree);
  };
}

const DEFAULT_REMARK_PLUGINS = [remarkGfm, remarkCjkBoldFallback] as never;
const PRESERVE_BREAKS_REMARK_PLUGINS = [
  remarkGfm,
  remarkCjkBoldFallback,
  remarkPreserveLineBreaks,
] as never;
const DOC_SANITIZE_SCHEMA = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href || []), "file"],
    src: [...(defaultSchema.protocols?.src || []), "file"],
  },
};
const DOC_REHYPE_PLUGINS = [
  rehypeRaw,
  [rehypeSanitize, DOC_SANITIZE_SCHEMA],
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
] as never;
const DOC_REHYPE_PLUGINS_WITH_LOCAL_PATHS = [
  rehypeRaw,
  [rehypeSanitize, DOC_SANITIZE_SCHEMA],
  rehypeBareLocalPaths,
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
] as never;
const STREAMING_REHYPE_PLUGINS = [
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
  rehypeStreamTokenFade,
] as never;
const STREAMING_REHYPE_PLUGINS_WITH_LOCAL_PATHS = [
  rehypeBareLocalPaths,
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
  rehypeStreamTokenFade,
] as never;

function MarkdownTableCell({
  children,
  ...props
}: React.ComponentPropsWithoutRef<"td">) {
  const plain = extractNodePlainText(children).trim();
  const isProseCell =
    plain.length >= 22 &&
    /\s|[\u4e00-\u9fff]/.test(plain) &&
    !(/^(https?:\/\/|file:\/\/)/i.test(plain) || hasLocalPathPrefix(plain));

  return (
    <td
      {...props}
      className={`${props.className || ""} ${isProseCell ? "chat-table-cell-prose" : ""}`.trim()}
    >
      {children}
    </td>
  );
}

function MarkdownCode({
  className,
  children,
  softWrap,
  onDark,
  onOpenArtifact,
  ...props
}: React.ComponentPropsWithoutRef<"code"> & {
  softWrap: boolean;
  onDark: boolean;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const inTable = useContext(InTableContext);
  const inPre = useContext(InPreContext);
  const inLink = useContext(InLinkContext);
  const rawStr = String(children).trim();
  const isBlock = inPre || Boolean(className) || String(children).includes("\n");
  if (!isBlock) {
    if (!inLink && isLikelyLocalFilePath(rawStr)) {
      const normalizedPath = normalizeArtifactPath(rawStr);
      if (isImageFilePath(normalizedPath)) {
        return (
          <InlineArtifactImage
            targetPath={normalizedPath}
            alreadyNormalized
            inTable={inTable}
            onDark={onDark}
            onOpenArtifact={onOpenArtifact}
          />
        );
      }
      if (onOpenArtifact) {
        return (
          <InlineFileLink
            targetPath={normalizedPath}
            alreadyNormalized
            onDark={onDark}
            onOpenArtifact={onOpenArtifact}
          />
        );
      }
    }
    return (
      <code
        className={`inline-code ${
          inTable
            ? rawStr.length <= 24
              ? "whitespace-nowrap"
              : "break-words"
            : "break-words [overflow-wrap:anywhere]"
        }`}
        {...props}
      >
        {children}
      </code>
    );
  }
  return (
    <CodeBlock className={className} softWrap={softWrap}>
      {children}
    </CodeBlock>
  );
}

function DocumentImage({
  src,
  alt,
  width,
  height,
  className,
  onOpenArtifact,
}: {
  src: string;
  alt?: string;
  width?: string | number;
  height?: string | number;
  className?: string;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const inLink = useContext(InLinkContext);
  const [loadError, setLoadError] = useState(false);
  const trimmedSrc = (src || "").trim();
  const isExternal = /^(https?:|data:image\/|blob:)/i.test(trimmedSrc);
  const isApiAsset = isAllowedApiAssetUrl(trimmedSrc);
  const normLocal = isExternal
    ? ""
    : isApiAsset
      ? trimmedSrc
      : normalizeArtifactPath(trimmedSrc);
  const resolvedSrc = isExternal || isApiAsset
    ? trimmedSrc
    : resolveInlineImageUrl(normLocal, { alreadyNormalized: true });

  if (!resolvedSrc) return null;

  if (loadError) {
    if (!isExternal && normLocal && onOpenArtifact && !inLink) {
      return (
        <InlineFileLink
          targetPath={normLocal}
          alreadyNormalized
          label={alt || undefined}
          onOpenArtifact={onOpenArtifact}
        />
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-xs text-slate-500">
        <FileImage className="h-3.5 w-3.5 shrink-0 opacity-75" />
        <span>{alt || src}</span>
      </span>
    );
  }

  const canOpen = Boolean(!inLink && !isExternal && normLocal && onOpenArtifact);

  return (
    <img
      src={resolvedSrc}
      alt={alt || ""}
      width={width}
      height={height}
      loading="lazy"
      decoding="async"
      onError={() => setLoadError(true)}
      onClick={
        canOpen
          ? (e) => {
              e.stopPropagation();
              onOpenArtifact!(normLocal, alt || undefined);
            }
          : undefined
      }
      className={`${className || ""} ${canOpen ? "cursor-pointer" : ""}`.trim() || undefined}
    />
  );
}

function MarkdownLink({
  href,
  children,
  baseDir,
  onDark,
  onOpenArtifact,
}: {
  href?: string;
  children?: React.ReactNode;
  baseDir?: string;
  onDark: boolean;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const inTable = useContext(InTableContext);
  const labelText = extractNodePlainText(children).trim();
  const containsImage = hasImageDescendant(children);
  const rawHref = (href || "").trim();
  const resolvedHref = rawHref ? resolveRelativeLocalPath(rawHref, baseDir) : "";
  const isRelativeLocalFromDoc = Boolean(
    baseDir &&
      rawHref &&
      !rawHref.startsWith("#") &&
      !rawHref.startsWith("//") &&
      !rawHref.startsWith("/") &&
      !rawHref.startsWith("~/") &&
      !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref) &&
      resolvedHref.startsWith("/"),
  );

  if (!containsImage) {
    const localHref =
      resolvedHref && (isLikelyLocalFilePath(resolvedHref) || isRelativeLocalFromDoc)
        ? normalizeArtifactPath(resolvedHref.split("#")[0])
        : "";
    const localLabel =
      !resolvedHref && isLikelyLocalFilePath(labelText)
        ? normalizeArtifactPath(labelText)
        : "";
    const localTarget = localHref || localLabel;

    if (localTarget) {
      if (isImageFilePath(localTarget)) {
        return (
          <InlineArtifactImage
            targetPath={localTarget}
            alreadyNormalized
            label={localHref ? labelText : undefined}
            inTable={inTable}
            onDark={onDark}
            onOpenArtifact={onOpenArtifact}
          />
        );
      }
      if (onOpenArtifact) {
        return (
          <InlineFileLink
            targetPath={localTarget}
            alreadyNormalized
            label={localHref ? labelText : undefined}
            onDark={onDark}
            onOpenArtifact={onOpenArtifact}
          />
        );
      }
    }
  }

  const isHashOnly = rawHref.startsWith("#");
  const isExternalHttpUrl = /^https?:\/\//i.test(resolvedHref);
  const isAllowedAssetHref = isAllowedApiAssetUrl(resolvedHref);
  const isSingleSlashRootPath =
    resolvedHref.startsWith("/") && !resolvedHref.startsWith("//");
  const normalizedHref = resolvedHref
    ? normalizeArtifactPath(resolvedHref.split("#")[0])
    : "";
  const isLocalPathTarget = Boolean(
    normalizedHref &&
      (hasLocalPathPrefix(normalizedHref) ||
        resolvedHref.startsWith("file://") ||
        isRelativeLocalFromDoc),
  );
  const isLocalImageLink = Boolean(
    containsImage &&
      onOpenArtifact &&
      resolvedHref &&
      (isLikelyLocalFilePath(resolvedHref) ||
        isRelativeLocalFromDoc ||
        (isExternalHttpUrl && isImageFilePath(resolvedHref)) ||
        /^data:image\//i.test(resolvedHref)),
  );
  const shouldInterceptRootOrLocalNav = Boolean(
    !isHashOnly &&
      !isLocalImageLink &&
      !isExternalHttpUrl &&
      !isAllowedAssetHref &&
      (isLocalPathTarget || isSingleSlashRootPath),
  );
  const openInNewTab =
    !isHashOnly && !isLocalImageLink && !shouldInterceptRootOrLocalNav;

  return (
    <InLinkContext.Provider value={true}>
      <a
        href={resolvedHref || href}
        target={openInNewTab ? "_blank" : undefined}
        rel={openInNewTab ? "noopener noreferrer" : undefined}
        onClick={(e) => {
          e.stopPropagation();
          if (isLocalImageLink) {
            e.preventDefault();
            const target =
              isExternalHttpUrl || /^data:image\//i.test(resolvedHref)
                ? resolvedHref.split("#")[0]
                : normalizedHref || resolvedHref.split("#")[0];
            onOpenArtifact!(target, labelText || undefined);
            return;
          }
          if (shouldInterceptRootOrLocalNav) {
            e.preventDefault();
            if (isLocalPathTarget && normalizedHref) {
              if (onOpenArtifact) {
                onOpenArtifact(normalizedHref, labelText || undefined);
              } else {
                void Promise.resolve(
                  shellBridge.revealInFileManager(normalizedHref),
                ).catch(() => {});
              }
            }
          }
        }}
        className={
          containsImage
            ? "inline-block align-middle no-underline transition hover:opacity-90"
            : `inline-flex max-w-full items-center gap-0.5 break-all font-medium underline underline-offset-[3px] transition ${
                onDark
                  ? "text-sky-300 decoration-sky-400/50 hover:text-sky-200"
                  : "text-blue-600 decoration-blue-300/80 hover:text-blue-800"
              }`
        }
      >
        <span>{children}</span>
        {!containsImage && isExternalHttpUrl && (
          <ExternalLink className="ml-0.5 inline h-3 w-3 shrink-0 opacity-70" />
        )}
      </a>
    </InLinkContext.Provider>
  );
}

function MarkdownImage({
  src,
  alt,
  width,
  height,
  className,
  allowHtml,
  baseDir,
  onDark,
  onOpenArtifact,
}: {
  src?: string;
  alt?: string;
  width?: string | number;
  height?: string | number;
  className?: string;
  allowHtml: boolean;
  baseDir?: string;
  onDark: boolean;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const inTable = useContext(InTableContext);
  const inLink = useContext(InLinkContext);
  if (!src) return null;
  const resolvedSrc = resolveRelativeLocalPath(src, baseDir);

  if (allowHtml) {
    return (
      <DocumentImage
        src={resolvedSrc}
        alt={alt}
        width={width}
        height={height}
        className={className}
        onOpenArtifact={onOpenArtifact}
      />
    );
  }

  if (inLink) {
    return (
      <img
        src={resolveInlineImageUrl(resolvedSrc)}
        alt={alt || ""}
        loading="lazy"
        decoding="async"
        className="inline-block max-h-20 w-auto max-w-[140px] rounded-lg border border-slate-200/85 bg-white/90 object-contain align-middle shadow-2xs"
      />
    );
  }

  return (
    <InlineArtifactImage
      targetPath={resolvedSrc}
      alt={alt}
      inTable={inTable}
      onDark={onDark}
      onOpenArtifact={onOpenArtifact}
    />
  );
}

const MarkdownSegment = React.memo(function MarkdownSegment({
  text,
  streaming,
  softWrap,
  allowHtml,
  preserveLineBreaks,
  baseDir,
  onDark,
  onOpenArtifact,
}: {
  text: string;
  streaming: boolean;
  softWrap: boolean;
  allowHtml: boolean;
  preserveLineBreaks: boolean;
  baseDir?: string;
  onDark: boolean;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const components = useMemo(
    () => ({
      pre({ children }: { children?: React.ReactNode }) {
        return <InPreContext.Provider value={true}>{children}</InPreContext.Provider>;
      },
      table({ children }: { children?: React.ReactNode }) {
        return (
          <div className="chat-table-scroll my-2.5 max-w-full overflow-x-auto rounded-xl border border-slate-200/85 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
            <InTableContext.Provider value={true}>
              <table>{children}</table>
            </InTableContext.Provider>
          </div>
        );
      },
      td(props: React.ComponentPropsWithoutRef<"td">) {
        return <MarkdownTableCell {...props} />;
      },
      code(props: React.ComponentPropsWithoutRef<"code">) {
        return (
          <MarkdownCode
            {...props}
            softWrap={softWrap}
            onDark={onDark}
            onOpenArtifact={onOpenArtifact}
          />
        );
      },
      a({ href, children }: { href?: string; children?: React.ReactNode }) {
        return (
          <MarkdownLink
            href={href}
            baseDir={baseDir}
            onDark={onDark}
            onOpenArtifact={onOpenArtifact}
          >
            {children}
          </MarkdownLink>
        );
      },
      img({
        src,
        alt,
        width,
        height,
        className,
      }: React.ComponentPropsWithoutRef<"img">) {
        return (
          <MarkdownImage
            src={src}
            alt={alt}
            width={width}
            height={height}
            className={className}
            allowHtml={allowHtml}
            baseDir={baseDir}
            onDark={onDark}
            onOpenArtifact={onOpenArtifact}
          />
        );
      },
      source({ srcSet, ...props }: React.ComponentPropsWithoutRef<"source">) {
        const resolved = srcSet ? resolveImageSrcSet(srcSet, baseDir) : srcSet;
        return <source {...props} srcSet={resolved} />;
      },
    }),
    [softWrap, allowHtml, baseDir, onDark, onOpenArtifact],
  );

  const hasLocalArtifactHandler = Boolean(onOpenArtifact);
  const rehypePlugins = streaming
    ? hasLocalArtifactHandler
      ? STREAMING_REHYPE_PLUGINS_WITH_LOCAL_PATHS
      : STREAMING_REHYPE_PLUGINS
    : allowHtml
      ? hasLocalArtifactHandler
        ? DOC_REHYPE_PLUGINS_WITH_LOCAL_PATHS
        : DOC_REHYPE_PLUGINS
      : hasLocalArtifactHandler
        ? STATIC_REHYPE_PLUGINS_WITH_LOCAL_PATHS
        : STATIC_REHYPE_PLUGINS;

  const remarkPlugins = preserveLineBreaks
    ? PRESERVE_BREAKS_REMARK_PLUGINS
    : DEFAULT_REMARK_PLUGINS;

  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={safeMarkdownUrlTransform}
      components={components}
    >
      {text}
    </ReactMarkdown>
  );
});

export const MarkdownRenderer = React.memo(function MarkdownRenderer({
  text,
  streaming = false,
  softWrap = false,
  allowHtml = false,
  preserveLineBreaks = false,
  baseDir,
  onDark = false,
  onOpenArtifact,
}: {
  text: string;
  streaming?: boolean;
  softWrap?: boolean;
  allowHtml?: boolean;
  preserveLineBreaks?: boolean;
  baseDir?: string;
  onDark?: boolean;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const blocks = useMemo(
    () => (streaming ? splitStreamingMarkdownBlocks(text) : [text]),
    [text, streaming],
  );

  return (
    <div
      className={`chat-markdown ${allowHtml ? "chat-markdown--doc" : ""} min-w-0 max-w-full ${
        onDark ? "chat-markdown--on-dark" : ""
      } ${softWrap ? "break-words [overflow-wrap:anywhere]" : ""}`}
    >
      {blocks.map((blockText, idx) => (
        <MarkdownSegment
          key={streaming ? `sb_${idx}` : "static"}
          text={blockText}
          streaming={streaming}
          softWrap={softWrap}
          allowHtml={allowHtml}
          preserveLineBreaks={preserveLineBreaks}
          baseDir={baseDir}
          onDark={onDark}
          onOpenArtifact={onOpenArtifact}
        />
      ))}
      {streaming && <span className="chat-typing-cursor" aria-hidden="true" />}
    </div>
  );
});
