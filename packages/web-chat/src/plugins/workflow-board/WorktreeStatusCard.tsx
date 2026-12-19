import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  FolderGit2,
  GitBranch,
  Loader2,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  api,
  type RunWorktreesResponse,
  type WorkflowRunState,
  type WorkflowRunStatus,
  type WorktreeChangedFile,
  type WorktreeHealthState,
  type WorktreeItem,
  type WorktreeRole,
} from "../../api";
import {
  WorktreeDiffPreview,
  formatWorktreeErrorMessage,
} from "./WorktreeDiffPreview";

export function isCleanupAllowedForRunStatus(status: WorkflowRunStatus): boolean {
  return (
    status === "awaiting_final_review" ||
    status === "done" ||
    status === "stopped" ||
    status === "failed"
  );
}

export function worktreeRoleMeta(
  role: WorktreeRole,
  isZh: boolean = true,
): {
  label: string;
  badgeClass: string;
  accentHex: string;
  tintHex: string;
  borderHex: string;
} {
  if (role === "backend") {
    return {
      label: isZh ? "后端" : "Backend",
      badgeClass: "border-sky-200 bg-sky-50 text-sky-700",
      accentHex: "#0284c7",
      tintHex: "#f0f9ff",
      borderHex: "#7dd3fc",
    };
  }
  return {
    label: isZh ? "前端" : "Frontend",
    badgeClass: "border-indigo-200 bg-indigo-50 text-indigo-700",
    accentHex: "#4f46e5",
    tintHex: "#eef2ff",
    borderHex: "#a5b4fc",
  };
}

export function worktreeHealthMeta(
  state: WorktreeHealthState,
  isZh: boolean = true,
): {
  label: string;
  badgeClass: string;
  dotHex: string;
  strokeHex: string;
} {
  switch (state) {
    case "running":
      return {
        label: isZh ? "执行中" : "Running",
        badgeClass: "border-sky-200 bg-sky-50 text-sky-700",
        dotHex: "#0284c7",
        strokeHex: "#38bdf8",
      };
    case "awaiting_merge":
      return {
        label: isZh ? "待总审合入" : "Awaiting Merge",
        badgeClass: "border-amber-200 bg-amber-50 text-amber-800",
        dotHex: "#d97706",
        strokeHex: "#f59e0b",
      };
    case "merged_cleanable":
      return {
        label: isZh ? "已合入可清理" : "Merged · Cleanable",
        badgeClass: "border-emerald-200 bg-emerald-50 text-emerald-700",
        dotHex: "#059669",
        strokeHex: "#10b981",
      };
    case "stale_dirty":
      return {
        label: isZh ? "遗留未清理" : "Stale / Dirty",
        badgeClass: "border-rose-200 bg-rose-50 text-rose-700",
        dotHex: "#e11d48",
        strokeHex: "#fb7185",
      };
    case "missing_dir":
      return {
        label: isZh ? "目录缺失" : "Missing Dir",
        badgeClass: "border-orange-200 bg-orange-50 text-orange-800",
        dotHex: "#ea580c",
        strokeHex: "#fb923c",
      };
  }
}

export type WorktreeChangedFilesProbeState = "ready" | "missing_dir" | "unknown";

export function getWorktreeChangedFilesProbeState(
  item: Pick<WorktreeItem, "exists" | "healthState" | "dirtyCount">,
): WorktreeChangedFilesProbeState {
  if (!item.exists || item.healthState === "missing_dir") {
    return "missing_dir";
  }
  if (item.dirtyCount === null || item.dirtyCount === undefined) {
    return "unknown";
  }
  return "ready";
}

export function formatNullableMetric(
  value: number | null | undefined,
  isZh: boolean = true,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return isZh ? "未知" : "Unknown";
  }
  return String(value);
}

export function summarizeChangedFilesStats(files: readonly WorktreeChangedFile[]): {
  additions: number;
  deletions: number;
  hasBinary: boolean;
} {
  let additions = 0;
  let deletions = 0;
  let hasBinary = false;
  for (const f of files) {
    if (f.additions === null || f.deletions === null) {
      hasBinary = true;
    } else {
      additions += f.additions;
      deletions += f.deletions;
    }
  }
  return { additions, deletions, hasBinary };
}

export function sortChangedFilesWithOverlapFirst(
  files: readonly WorktreeChangedFile[],
  overlappingFiles: readonly string[],
): WorktreeChangedFile[] {
  const overlapSet = new Set(overlappingFiles);
  return files.slice().sort((a, b) => {
    const aOverlap = overlapSet.has(a.path) ? 0 : 1;
    const bOverlap = overlapSet.has(b.path) ? 0 : 1;
    if (aOverlap !== bOverlap) return aOverlap - bOverlap;
    return a.path.localeCompare(b.path);
  });
}

function fileStatusBadge(status: WorktreeChangedFile["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "A":
      return { label: "A", className: "bg-emerald-100 text-emerald-800" };
    case "D":
      return { label: "D", className: "bg-rose-100 text-rose-800" };
    case "?":
      return { label: "?", className: "bg-sky-100 text-sky-800" };
    default:
      return { label: "M", className: "bg-amber-100 text-amber-800" };
  }
}

export interface WorktreeChangedFileListProps {
  runId: string;
  role: WorktreeRole;
  files: readonly WorktreeChangedFile[];
  overlappingFiles: readonly string[];
  selectedFile: string | null;
  onSelectFile: (file: string | null) => void;
  probeState?: WorktreeChangedFilesProbeState;
  diffRefreshToken?: string | number;
  onRetryProbe?: () => void;
  retryingProbe?: boolean;
  onCopy?: (text: string, label: string) => void;
  isZh?: boolean;
}

export const WorktreeChangedFileList: React.FC<WorktreeChangedFileListProps> = ({
  runId,
  role,
  files,
  overlappingFiles,
  selectedFile,
  onSelectFile,
  probeState = "ready",
  diffRefreshToken,
  onRetryProbe,
  retryingProbe = false,
  onCopy,
  isZh = true,
}) => {
  const overlapSet = useMemo(() => new Set(overlappingFiles), [overlappingFiles]);
  const sortedFiles = useMemo(
    () => sortChangedFilesWithOverlapFirst(files, overlappingFiles),
    [files, overlappingFiles],
  );

  if (sortedFiles.length === 0) {
    if (probeState === "missing_dir") {
      return (
        <div
          data-testid={`worktree-files-missing-${role}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-orange-200 bg-orange-50/75 px-3 py-2 text-[11px] text-orange-800"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-orange-600" />
            <span>
              {isZh
                ? "磁盘目录已缺失，无法获取改动文件清单。"
                : "Worktree directory is missing; changed files are unavailable."}
            </span>
          </span>
          {onRetryProbe && (
            <button
              type="button"
              disabled={retryingProbe}
              onClick={onRetryProbe}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-orange-300 bg-white px-2 py-0.5 text-[10px] font-medium text-orange-800 hover:bg-orange-100/70 disabled:opacity-50"
            >
              <RefreshCw className={`h-2.5 w-2.5 ${retryingProbe ? "animate-spin" : ""}`} />
              <span>{isZh ? "重试" : "Retry"}</span>
            </button>
          )}
        </div>
      );
    }

    if (probeState === "unknown") {
      return (
        <div
          data-testid={`worktree-files-unknown-${role}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] text-amber-900"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
            <span>
              {isZh
                ? "改动文件清单未知（Git 探测未完成或基线异常），请勿据此判定为无改动。"
                : "Changed file list is unknown (Git probe incomplete); do not assume clean."}
            </span>
          </span>
          {onRetryProbe && (
            <button
              type="button"
              disabled={retryingProbe}
              onClick={onRetryProbe}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-medium text-amber-900 hover:bg-amber-100/70 disabled:opacity-50"
            >
              <RefreshCw className={`h-2.5 w-2.5 ${retryingProbe ? "animate-spin" : ""}`} />
              <span>{isZh ? "重试" : "Retry"}</span>
            </button>
          )}
        </div>
      );
    }

    return (
      <div
        data-testid={`worktree-files-empty-${role}`}
        className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3 py-2 text-[11px] text-slate-500"
      >
        {isZh ? "当前相对基线无文件改动。" : "No changed files relative to base commit."}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {probeState !== "ready" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[10.5px] text-amber-900">
          <span className="inline-flex items-center gap-1">
            <AlertTriangle className="h-3 w-3 shrink-0 text-amber-600" />
            <span>
              {probeState === "missing_dir"
                ? isZh
                  ? "目录已缺失，以下清单可能已过期。"
                  : "Directory missing; file list may be stale."
                : isZh
                  ? "Git 状态探测不完整（未知），清单可能不完整。"
                  : "Git probe incomplete (unknown); list may be partial."}
            </span>
          </span>
          {onRetryProbe && (
            <button
              type="button"
              disabled={retryingProbe}
              onClick={onRetryProbe}
              className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-1.5 py-0.5 text-[10px] font-medium text-amber-900 hover:bg-amber-100/70 disabled:opacity-50"
            >
              <RefreshCw className={`h-2.5 w-2.5 ${retryingProbe ? "animate-spin" : ""}`} />
              <span>{isZh ? "重试" : "Retry"}</span>
            </button>
          )}
        </div>
      )}
      <div
        role="group"
        aria-label={isZh ? "改动文件列表" : "Changed files"}
        className="max-h-[210px] divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200 bg-white"
      >
        {sortedFiles.map((f) => {
          const isOverlap = overlapSet.has(f.path);
          const isSelected = selectedFile === f.path;
          const statusStyle = fileStatusBadge(f.status);
          return (
            <button
              key={f.path}
              type="button"
              data-testid={`worktree-file-row-${role}`}
              aria-pressed={isSelected}
              onClick={() => onSelectFile(isSelected ? null : f.path)}
              className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] transition ${
                isSelected
                  ? "bg-sky-50/90 text-slate-900"
                  : isOverlap
                    ? "bg-rose-50/55 hover:bg-rose-50"
                    : "hover:bg-slate-50"
              }`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span
                  className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-[10px] font-semibold ${statusStyle.className}`}
                >
                  {statusStyle.label}
                </span>
                <span
                  className={`min-w-0 truncate font-mono ${
                    isOverlap ? "font-semibold text-rose-800" : "text-slate-700"
                  }`}
                  title={f.path}
                >
                  {f.path}
                </span>
                {isOverlap && (
                  <span className="shrink-0 rounded border border-rose-300 bg-rose-100 px-1 py-0.2 text-[9.5px] font-semibold text-rose-700">
                    {isZh ? "重叠" : "Overlap"}
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
                {f.additions === null || f.deletions === null ? (
                  <span className="text-slate-400">{isZh ? "二进制" : "binary"}</span>
                ) : (
                  <>
                    <span className="text-emerald-700">+{f.additions}</span>
                    <span className="text-rose-700">-{f.deletions}</span>
                  </>
                )}
                <FileDiff className="h-3 w-3 text-slate-400" />
              </div>
            </button>
          );
        })}
      </div>

      {selectedFile && (
        <WorktreeDiffPreview
          runId={runId}
          role={role}
          file={selectedFile}
          refreshToken={diffRefreshToken}
          isZh={isZh}
          onCopy={onCopy}
          onClose={() => onSelectFile(null)}
        />
      )}
    </div>
  );
};

export interface WorktreeStatusCardProps {
  run: WorkflowRunState;
  worktreeRevision?: number;
  isZh?: boolean;
  busyCleanup?: boolean;
  onCopy: (text: string, label: string) => void;
  onRequestCleanup?: () => void;
  onSnapshotChange?: (snapshot: RunWorktreesResponse | null, probeFailed: boolean) => void;
}

export const WorktreeStatusCard: React.FC<WorktreeStatusCardProps> = ({
  run,
  worktreeRevision = 0,
  isZh = true,
  busyCleanup = false,
  onCopy,
  onRequestCleanup,
  onSnapshotChange,
}) => {
  const hasAnyWorktreeRecord = Boolean(run.worktrees.backend || run.worktrees.frontend);
  const worktreeStateSignature = [
    run.worktrees.backend?.status ?? "none",
    run.worktrees.backend?.path ?? "",
    run.worktrees.backend?.branch ?? "",
    run.worktrees.frontend?.status ?? "none",
    run.worktrees.frontend?.path ?? "",
    run.worktrees.frontend?.branch ?? "",
  ].join("|");

  const [expanded, setExpanded] = useState(false);
  const [snapshot, setSnapshot] = useState<RunWorktreesResponse | null>(null);
  const [probeGeneration, setProbeGeneration] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedRoles, setExpandedRoles] = useState<Record<string, boolean>>({});
  const [selectedDiffByRole, setSelectedDiffByRole] = useState<
    Record<string, string | null>
  >({});
  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const onSnapshotChangeRef = useRef(onSnapshotChange);
  onSnapshotChangeRef.current = onSnapshotChange;
  const prevRunIdRef = useRef(run.runId);
  const prevSyncKeyRef = useRef(`${run.runId}::${worktreeStateSignature}::${worktreeRevision}`);

  useEffect(() => {
    onSnapshotChangeRef.current?.(error ? null : snapshot, Boolean(error));
  }, [snapshot, error]);

  const fetchRunWorktrees = useCallback(
    async (targetRunId: string) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await api.getRunWorktrees(targetRunId, {
          signal: controller.signal,
        });
        if (controller.signal.aborted || reqSeqRef.current !== seq) return;
        setSnapshot(res);
        setProbeGeneration((gen) => gen + 1);
        setSelectedDiffByRole((prev) => {
          const next: Record<string, string | null> = {};
          let changed = false;
          for (const [role, file] of Object.entries(prev)) {
            if (!file) continue;
            const matchedItem = res.items.find((it) => it.role === role);
            const stillExists =
              matchedItem &&
              matchedItem.changedFiles.some((cf) => cf.path === file);
            if (stillExists) {
              next[role] = file;
            } else {
              changed = true;
            }
          }
          if (!changed && Object.keys(prev).length === Object.keys(next).length) {
            return prev;
          }
          return next;
        });
      } catch (err) {
        if (
          controller.signal.aborted ||
          reqSeqRef.current !== seq ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        setError(formatWorktreeErrorMessage(err, isZh));
      } finally {
        if (!controller.signal.aborted && reqSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [isZh],
  );

  // Reset transient card state when switching run; invalidate snapshot & selected diff when role states change or cleanup succeeds
  useEffect(() => {
    const syncKey = `${run.runId}::${worktreeStateSignature}::${worktreeRevision}`;
    if (prevRunIdRef.current !== run.runId) {
      prevRunIdRef.current = run.runId;
      prevSyncKeyRef.current = syncKey;
      abortRef.current?.abort();
      abortRef.current = null;
      reqSeqRef.current += 1;
      setExpanded(false);
      setSnapshot(null);
      setLoading(false);
      setError(null);
      setExpandedRoles({});
      setSelectedDiffByRole({});
      return;
    }

    if (prevSyncKeyRef.current !== syncKey) {
      prevSyncKeyRef.current = syncKey;
      abortRef.current?.abort();
      abortRef.current = null;
      reqSeqRef.current += 1;
      setSnapshot(null);
      setError(null);
      setSelectedDiffByRole({});
      if (expandedRef.current) {
        void fetchRunWorktrees(run.runId);
      } else {
        setLoading(false);
      }
    }
  }, [run.runId, worktreeStateSignature, worktreeRevision, fetchRunWorktrees]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleToggleExpand = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      if (next && !snapshot && !loading) {
        void fetchRunWorktrees(run.runId);
      }
      return next;
    });
  }, [snapshot, loading, fetchRunWorktrees, run.runId]);

  if (!hasAnyWorktreeRecord) {
    return null;
  }

  const canCleanup =
    Boolean(onRequestCleanup) &&
    isCleanupAllowedForRunStatus(run.status) &&
    (run.worktrees.backend?.status === "active" ||
      run.worktrees.frontend?.status === "active");

  return (
    <div
      data-testid="worktree-status-card"
      className="rounded-lg border border-slate-200/90 bg-slate-50/70 p-2"
    >
      {/* Compact Collapsed / Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="worktree-status-toggle"
            aria-expanded={expanded}
            onClick={handleToggleExpand}
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-slate-700 transition hover:border-sky-300 hover:bg-sky-50/60 hover:text-sky-800"
          >
            {expanded ? (
              <ChevronDown className="h-3 w-3 text-slate-500" />
            ) : (
              <ChevronRight className="h-3 w-3 text-slate-500" />
            )}
            <FolderGit2 className="h-3 w-3 text-sky-600" />
            <span>{isZh ? "Worktree 实时状态" : "Worktree Status"}</span>
            {snapshot && snapshot.items.length > 0 && (
              <span className="rounded bg-slate-100 px-1 text-[9.5px] tabular-nums text-slate-600">
                {snapshot.items.length}
              </span>
            )}
          </button>

          {run.worktrees.backend && (
            <button
              type="button"
              onClick={() => onCopy(run.worktrees.backend!.path, "后端 worktree")}
              className="inline-flex items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[10px] text-sky-700 ring-1 ring-sky-200/80 hover:bg-sky-50"
              title={run.worktrees.backend.path}
            >
              <FolderGit2 className="h-3 w-3" />
              后端 WT
              <Copy className="h-2.5 w-2.5 opacity-70" />
            </button>
          )}
          {run.worktrees.frontend && (
            <button
              type="button"
              onClick={() => onCopy(run.worktrees.frontend!.path, "前端 worktree")}
              className="inline-flex items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[10px] text-indigo-700 ring-1 ring-indigo-200/80 hover:bg-indigo-50"
              title={run.worktrees.frontend.path}
            >
              <FolderGit2 className="h-3 w-3" />
              前端 WT
              <Copy className="h-2.5 w-2.5 opacity-70" />
            </button>
          )}
        </div>

        {expanded && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={loading}
              onClick={() => void fetchRunWorktrees(run.runId)}
              title={isZh ? "刷新 Worktree 体检" : "Refresh worktree probe"}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100 disabled:opacity-50"
            >
              <RefreshCw className={`h-2.5 w-2.5 ${loading ? "animate-spin" : ""}`} />
              <span>{isZh ? "刷新" : "Refresh"}</span>
            </button>
            {canCleanup && onRequestCleanup && (
              <button
                type="button"
                disabled={busyCleanup}
                onClick={onRequestCleanup}
                title={
                  isZh
                    ? "将清理当前工作流下全部活跃 worktree（含未提交安全检查）"
                    : "Cleans all active worktrees for this run (with safety check)"
                }
                className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
              >
                <Trash2 className="h-2.5 w-2.5" />
                <span>{isZh ? "清理本工作流全部 WT" : "Clean All Run WTs"}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Expanded Live Status Body */}
      {expanded && (
        <div className="mt-2 space-y-2">
          {loading && !snapshot && (
            <div className="flex items-center gap-1.5 rounded-md bg-white px-2.5 py-2 text-[11px] text-slate-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
              <span>{isZh ? "正在按需探测 Worktree 状态…" : "Probing worktrees…"}</span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700"
            >
              <span className="min-w-0 flex-1 break-words">{error}</span>
              <button
                type="button"
                onClick={() => void fetchRunWorktrees(run.runId)}
                className="shrink-0 rounded bg-red-600 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-red-700"
              >
                {isZh ? "重试" : "Retry"}
              </button>
            </div>
          )}

          {snapshot && snapshot.warnings.length > 0 && (
            <div className="rounded-md border border-amber-200 bg-amber-50/90 px-2.5 py-1.5 text-[10.5px] text-amber-800">
              {snapshot.warnings.map((w, idx) => (
                <div key={idx} className="flex items-start gap-1">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-600" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {snapshot && snapshot.items.length === 0 && !error && (
            <div className="rounded-md border border-dashed border-slate-200 bg-white px-2.5 py-2 text-[11px] text-slate-500">
              {isZh
                ? "当前工作流没有活跃的独立 worktree（已清理或串行模式）。"
                : "No active worktrees for this run (cleaned or serial mode)."}
            </div>
          )}

          {snapshot &&
            snapshot.items.map((item: WorktreeItem) => {
              const roleMeta = worktreeRoleMeta(item.role, isZh);
              const healthMeta = worktreeHealthMeta(item.healthState, isZh);
              const probeState = getWorktreeChangedFilesProbeState(item);
              const stats = summarizeChangedFilesStats(item.changedFiles);
              const filesOpen = Boolean(expandedRoles[item.role]);
              const hasOverlap = item.overlappingFiles.length > 0;

              return (
                <div
                  key={`${item.runId}:${item.role}`}
                  data-testid={`worktree-item-${item.role}`}
                  className={`rounded-lg border bg-white p-2 ${
                    hasOverlap
                      ? "border-rose-300 ring-1 ring-rose-200/70"
                      : "border-slate-200"
                  }`}
                >
                  {/* Single Compact Metrics Row */}
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10.5px]">
                      <span
                        className={`rounded border px-1.5 py-0.2 font-semibold ${roleMeta.badgeClass}`}
                      >
                        {roleMeta.label}
                      </span>
                      <span
                        className="inline-flex max-w-[190px] items-center gap-1 truncate font-mono text-slate-700"
                        title={item.branch}
                      >
                        <GitBranch className="h-3 w-3 shrink-0 text-slate-400" />
                        <span className="truncate">{item.branch}</span>
                      </span>
                      <span
                        className={`rounded-full border px-1.5 py-0.2 text-[10px] font-medium ${healthMeta.badgeClass}`}
                      >
                        {healthMeta.label}
                      </span>
                      <span className="font-mono text-[10px] tabular-nums text-slate-600">
                        ↑{formatNullableMetric(item.aheadCount, isZh)} /{" "}
                        {isZh ? "落后" : "behind"} {formatNullableMetric(item.behindMainCount, isZh)}
                      </span>
                      <span className="font-mono text-[10px] tabular-nums text-slate-600">
                        {probeState === "missing_dir" ? (
                          <span className="text-orange-700">
                            {isZh ? "文件: 目录缺失" : "Files: missing"}
                          </span>
                        ) : probeState === "unknown" ? (
                          <span className="text-amber-700">
                            {isZh ? "文件: 未知" : "Files: unknown"}
                          </span>
                        ) : (
                          <>
                            {item.changedFiles.length} {isZh ? "文件" : "files"}
                            {item.changedFiles.length > 0 && (
                              <>
                                {" "}
                                <span className="text-emerald-700">+{stats.additions}</span>
                                <span className="text-slate-400">/</span>
                                <span className="text-rose-700">-{stats.deletions}</span>
                                {stats.hasBinary && (
                                  <span className="text-slate-400">
                                    {isZh ? " · 含二进制" : " · bin"}
                                  </span>
                                )}
                              </>
                            )}
                          </>
                        )}
                      </span>
                      <span className="font-mono text-[10px] tabular-nums text-slate-500">
                        {isZh ? "未提交" : "dirty"}: {formatNullableMetric(item.dirtyCount, isZh)}
                      </span>
                      {hasOverlap && (
                        <span className="inline-flex items-center gap-0.5 rounded border border-rose-300 bg-rose-100 px-1.5 py-0.2 text-[10px] font-semibold text-rose-700">
                          <AlertTriangle className="h-2.5 w-2.5" />
                          {isZh
                            ? `重叠 ${item.overlappingFiles.length}`
                            : `Overlap ${item.overlappingFiles.length}`}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          onCopy(
                            item.path,
                            item.role === "backend" ? "后端 worktree" : "前端 worktree",
                          )
                        }
                        title={item.path}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100"
                      >
                        <Copy className="h-2.5 w-2.5" />
                        <span>{isZh ? "路径" : "Path"}</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`worktree-files-toggle-${item.role}`}
                        aria-expanded={filesOpen}
                        onClick={() =>
                          setExpandedRoles((prev) => ({
                            ...prev,
                            [item.role]: !prev[item.role],
                          }))
                        }
                        className="inline-flex items-center gap-0.5 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-50"
                      >
                        {filesOpen ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                        <span>
                          {probeState === "missing_dir"
                            ? isZh
                              ? "文件 (缺目录)"
                              : "Files (missing)"
                            : probeState === "unknown"
                              ? isZh
                                ? "文件 (未知)"
                                : "Files (unknown)"
                              : isZh
                                ? `文件 (${item.changedFiles.length})`
                                : `Files (${item.changedFiles.length})`}
                        </span>
                      </button>
                    </div>
                  </div>

                  {/* Expandable Changed Files + Inline Read-only Diff */}
                  {filesOpen && (
                    <div className="mt-2 border-t border-slate-100 pt-2">
                      <WorktreeChangedFileList
                        runId={item.runId}
                        role={item.role}
                        files={item.changedFiles}
                        overlappingFiles={item.overlappingFiles}
                        selectedFile={
                          selectedDiffByRole[item.role] &&
                          item.changedFiles.some(
                            (cf) => cf.path === selectedDiffByRole[item.role],
                          )
                            ? selectedDiffByRole[item.role]!
                            : null
                        }
                        onSelectFile={(file) =>
                          setSelectedDiffByRole((prev) => ({
                            ...prev,
                            [item.role]: file,
                          }))
                        }
                        probeState={probeState}
                        diffRefreshToken={probeGeneration}
                        onRetryProbe={() => void fetchRunWorktrees(run.runId)}
                        retryingProbe={loading}
                        onCopy={onCopy}
                        isZh={isZh}
                      />
                    </div>
                  )}
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
};
