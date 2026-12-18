import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Copy,
  FileCode2,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import {
  api,
  type WorktreeDiffResponse,
  type WorktreeRole,
} from "../../api";

export interface WorktreeDiffPreviewProps {
  runId: string;
  role: WorktreeRole;
  file: string | null;
  refreshToken?: string | number;
  isZh?: boolean;
  onCopy?: (text: string, label: string) => void;
  onClose?: () => void;
}

export function extractWorktreeErrorCode(err: unknown): string {
  const fromObj = (obj: unknown): string => {
    if (!obj || typeof obj !== "object") return "";
    const code = (obj as { code?: unknown }).code;
    return typeof code === "string" ? code.trim() : "";
  };

  if (err && typeof err === "object" && "payload" in err) {
    const code = fromObj((err as { payload?: unknown }).payload);
    if (code) return code;
  }

  const msg = err instanceof Error ? err.message : String(err);
  try {
    const code = fromObj(JSON.parse(msg));
    if (code) return code;
  } catch {
    // ignore non-JSON message
  }
  return "";
}

export function isWorktreeTargetChangedError(err: unknown): boolean {
  if (err && typeof err === "object" && "status" in err && err.status === 404) return true;
  const code = extractWorktreeErrorCode(err);
  return code === "TARGET_CHANGED" || code === "WORKTREE_NOT_FOUND" || code === "RUN_NOT_FOUND";
}

export function formatWorktreeErrorMessage(err: unknown, isZh: boolean = true): string {
  const payload =
    err && typeof err === "object" && "payload" in err
      ? ((err as { payload?: Record<string, unknown> }).payload ?? null)
      : null;
  const code = extractWorktreeErrorCode(err);
  const serverMsg =
    typeof payload?.message === "string" && payload.message.trim()
      ? payload.message.trim()
      : err instanceof Error && err.message.trim()
        ? err.message.trim()
        : "";

  switch (code) {
    case "PATH_FORBIDDEN":
      return isZh
        ? `路径被安全策略拦截${serverMsg ? `：${serverMsg}` : ""}`
        : `Path blocked by security policy${serverMsg ? `: ${serverMsg}` : ""}`;
    case "FILE_NOT_CHANGED":
      return isZh
        ? "该文件已不在当前改动清单中，请刷新文件列表。"
        : "This file is no longer in the changed list. Refresh to update.";
    case "WORKTREE_NOT_FOUND":
      return isZh
        ? "目标 worktree 目录或分支不存在，请刷新状态。"
        : "Target worktree does not exist. Refresh to update.";
    case "RUN_NOT_FOUND":
      return isZh
        ? "对应工作流不存在，请刷新工作流列表。"
        : "Workflow run not found. Refresh the list.";
    case "TARGET_CHANGED":
      return isZh
        ? `清理目标已发生变化，原确认已失效，已为你刷新最新状态${serverMsg ? `（${serverMsg}）` : ""}。`
        : `Cleanup target changed; confirmation invalidated and state refreshed${serverMsg ? ` (${serverMsg})` : ""}.`;
    case "WORKTREE_BUSY":
      return isZh
        ? `当前工作树正忙或状态不允许清理${serverMsg ? `：${serverMsg}` : ""}`
        : `Worktree is busy or cannot be cleaned${serverMsg ? `: ${serverMsg}` : ""}`;
    case "CLEANUP_FAILED":
      return isZh
        ? `清理失败，已保留现场${serverMsg ? `：${serverMsg}` : ""}`
        : `Cleanup failed; workspace preserved${serverMsg ? `: ${serverMsg}` : ""}`;
    case "GIT_TIMEOUT":
      return isZh
        ? "Git 读取超时（5s），请稍后点击重试。"
        : "Git probe timed out (5s). Click Retry.";
    case "GIT_PROBE_FAILED":
      return isZh
        ? `无法可靠获取 Git 差异${serverMsg ? `：${serverMsg}` : ""}`
        : `Failed to read Git diff${serverMsg ? `: ${serverMsg}` : ""}`;
    default:
      return (
        serverMsg ||
        (isZh ? "读取 Diff 失败，请重试。" : "Failed to load diff. Please retry.")
      );
  }
}

function classifyDiffLine(line: string): string {
  if (
    line.startsWith("diff --git") ||
    line.startsWith("+++") ||
    line.startsWith("---") ||
    line.startsWith("index ")
  ) {
    return "bg-slate-100/90 font-semibold text-slate-700";
  }
  if (line.startsWith("@@")) {
    return "bg-sky-50/90 text-sky-700";
  }
  if (line.startsWith("+")) {
    return "bg-emerald-50/90 text-emerald-800";
  }
  if (line.startsWith("-")) {
    return "bg-rose-50/90 text-rose-800";
  }
  return "text-slate-700";
}

export const WorktreeDiffPreview: React.FC<WorktreeDiffPreviewProps> = ({
  runId,
  role,
  file,
  refreshToken,
  isZh = true,
  onCopy,
  onClose,
}) => {
  const [data, setData] = useState<WorktreeDiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const reqSeqRef = useRef(0);

  const loadDiff = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setData(null);

    api
      .getWorktreeDiff(runId, role, file, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted || reqSeqRef.current !== seq) return;
        setData(res);
        setLoading(false);
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          reqSeqRef.current !== seq ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        setError(formatWorktreeErrorMessage(err, isZh));
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [runId, role, file, reloadNonce, refreshToken, isZh]);

  const roleLabel =
    role === "backend" ? (isZh ? "后端" : "Backend") : isZh ? "前端" : "Frontend";
  const lines = data && !data.binary && data.diff ? data.diff.split("\n") : [];

  return (
    <div
      data-testid="worktree-diff-preview"
      className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xs"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/90 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-slate-500" />
          <span
            className={`shrink-0 rounded px-1.5 py-0.2 text-[10px] font-medium ${
              role === "backend"
                ? "bg-sky-100 text-sky-800"
                : "bg-indigo-100 text-indigo-800"
            }`}
          >
            {roleLabel}
          </span>
          <span
            className="min-w-0 truncate font-mono text-[11px] font-medium text-slate-800"
            title={file || (isZh ? "全树受限 Diff" : "Bounded tree diff")}
          >
            {file || (isZh ? "全树改动预览" : "All changed files")}
          </span>
          <span className="shrink-0 rounded bg-slate-200/70 px-1 py-0.2 text-[9.5px] text-slate-600">
            {isZh ? "只读" : "Read-only"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {file && onCopy && (
            <button
              type="button"
              onClick={() => onCopy(file, isZh ? "文件路径" : "file path")}
              title={isZh ? "复制相对路径" : "Copy relative path"}
              aria-label={isZh ? "复制相对路径" : "Copy relative path"}
              className="rounded p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-700"
            >
              <Copy className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={loadDiff}
            disabled={loading}
            title={isZh ? "重新加载 Diff" : "Reload diff"}
            aria-label={isZh ? "重新加载 Diff" : "Reload diff"}
            className="rounded p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title={isZh ? "关闭 Diff 预览" : "Close diff preview"}
              aria-label={isZh ? "关闭 Diff 预览" : "Close diff preview"}
              className="rounded p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      {loading ? (
        <div className="flex items-center gap-2 px-3 py-5 text-[11.5px] text-slate-500">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
          <span>{isZh ? "正在读取只读 Diff…" : "Loading read-only diff…"}</span>
        </div>
      ) : error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 bg-red-50/80 px-3 py-2.5 text-[11.5px] text-red-700"
        >
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            onClick={loadDiff}
            className="shrink-0 rounded-md bg-red-600 px-2.5 py-1 text-[10.5px] font-medium text-white hover:bg-red-700"
          >
            {isZh ? "重试" : "Retry"}
          </button>
        </div>
      ) : data?.binary ? (
        <div
          data-testid="worktree-diff-binary"
          className="px-3 py-4 text-[11.5px] text-slate-600"
        >
          {isZh
            ? "检测到二进制文件，已跳过文本内容输出以保护界面可读性。"
            : "Binary file detected; text diff preview is omitted."}
        </div>
      ) : !data || !data.diff.trim() ? (
        <div
          data-testid="worktree-diff-empty"
          className="px-3 py-4 text-[11.5px] text-slate-500"
        >
          {isZh ? "当前无文本差异。" : "No text differences found."}
        </div>
      ) : (
        <div>
          {data.truncated && (
            <div
              data-testid="worktree-diff-truncated"
              className="flex items-center gap-1.5 border-b border-amber-200 bg-amber-50/90 px-3 py-1.5 text-[11px] text-amber-800"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
              <span>
                {isZh
                  ? "Diff 输出已达 64 KB 上限，已按 UTF-8 字符边界安全截断。"
                  : "Diff output reached the 64 KB limit and was safely truncated."}
              </span>
            </div>
          )}
          <div data-testid="worktree-diff-lines" className="max-h-[340px] overflow-auto bg-white py-1 font-mono text-[11px] leading-[1.5]">
            {lines.map((line, idx) => (
              <div
                key={idx}
                className={`whitespace-pre px-2.5 ${classifyDiffLine(line)}`}
              >
                {line || " "}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
