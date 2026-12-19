import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Calendar,
  Clock,
  Copy,
  FileDiff,
  FolderGit2,
  FolderOpen,
  GitBranch,
  History,
  Loader2,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  type VirtualRoom,
  type WorktreeItem,
  type WorktreeRole,
} from "../../api";
import {
  canSubmitForcedCleanup,
  type PendingCleanupConfirm,
} from "./WorkflowRunDetailBody";
import {
  cleanupRequestSignal,
  extractCleanupConfirmation,
  useWorktreeCleanupRequest,
} from "./worktree-cleanup";
import { formatWorktreeErrorMessage } from "./WorktreeDiffPreview";
import {
  WorktreeChangedFileList,
  formatNullableMetric,
  getWorktreeChangedFilesProbeState,
  worktreeHealthMeta,
  worktreeRoleMeta,
} from "./WorktreeStatusCard";
import { runStatusBadge } from "./workflow-view-helpers";
import {
  formatBeijingTimestamp,
  formatWorktreeTimeRangeLabel,
  type WorktreeTimeRange,
  type WorktreeTimelineModel,
  type WorktreeTimelineOrphanProject,
  type WorktreeTimelineRoleEntry,
  type WorktreeTimelineRunEntry,
} from "./worktree-timeline-model";
import { WorktreeRunStagesPanel } from "./WorktreeRunStagesPanel";

export interface WorktreeTimelineViewProps {
  model: WorktreeTimelineModel;
  range: WorktreeTimeRange;
  projectSlugFilter: string;
  keyword: string;
  onProjectSlugFilterChange: (slug: string) => void;
  onKeywordChange: (keyword: string) => void;
  onResetFilters: () => void;
  nowMs: number;
  diffRefreshToken?: string | number;
  retryingProbe?: boolean;
  isZh?: boolean;
  onRetryProbe?: () => Promise<void>;
  onOpenStageSubRoom: (subRoomId: string) => void;
  onOpenProjectRoom: (projectRoomId: string) => void;
  onCopy: (text: string, label: string) => void;
  onNotice?: (message: string) => void;
  onRoomsUpdated?: (rooms: VirtualRoom[]) => void;
  onAfterMutation: () => Promise<void>;
  renderOrphanStrip: (
    project: WorktreeTimelineOrphanProject,
    cleanupScope: string,
  ) => React.ReactNode;
}

interface TimelineRunCardProps {
  entry: WorktreeTimelineRunEntry;
  cleanupScope: string;
  nowMs: number;
  diffRefreshToken?: string | number;
  retryingProbe?: boolean;
  isZh: boolean;
  onRetryProbe?: () => Promise<void>;
  onOpenStageSubRoom: (subRoomId: string) => void;
  onOpenProjectRoom: (projectRoomId: string) => void;
  onCopy: (text: string, label: string) => void;
  onNotice?: (message: string) => void;
  onRoomsUpdated?: (rooms: VirtualRoom[]) => void;
  onAfterMutation: () => Promise<void>;
}

const TimelineRunCard: React.FC<TimelineRunCardProps> = ({
  entry,
  cleanupScope,
  nowMs,
  diffRefreshToken,
  retryingProbe = false,
  isZh,
  onRetryProbe,
  onOpenStageSubRoom,
  onOpenProjectRoom,
  onCopy,
  onNotice,
  onRoomsUpdated,
  onAfterMutation,
}) => {
  const [openDiffRole, setOpenDiffRole] = useState<WorktreeRole | null>(null);
  const [selectedFileByRole, setSelectedFileByRole] = useState<
    Partial<Record<WorktreeRole, string | null>>
  >({});
  const [busyCleanup, setBusyCleanup] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [cleanupConfirm, setCleanupConfirm] = useState<PendingCleanupConfirm | null>(null);

  const cleanupTarget = JSON.stringify([
    entry.runId,
    entry.canCleanRun,
    cleanupScope,
  ]);
  const cleanupRequest = useWorktreeCleanupRequest(cleanupTarget);

  useEffect(() => {
    setBusyCleanup(false);
    setCleanupError(null);
    setCleanupConfirm(null);
  }, [cleanupTarget]);

  // Close diff panel if live role disappears after cleanup
  useEffect(() => {
    if (!openDiffRole) return;
    const roleEntry = entry.roles.find((r) => r.role === openDiffRole);
    if (!roleEntry || roleEntry.state !== "live" || !roleEntry.liveItem?.exists) {
      setOpenDiffRole(null);
    }
  }, [entry.roles, openDiffRole]);

  const handleSafeCleanupRun = useCallback(
    async (confirmation?: PendingCleanupConfirm) => {
      if (
        !entry.canCleanRun ||
        (confirmation &&
          !canSubmitForcedCleanup(entry.runId, cleanupConfirm, confirmation))
      ) {
        return;
      }
      const request = cleanupRequest.begin();
      if (!request) return;
      setCleanupConfirm(null);
      setBusyCleanup(true);
      setCleanupError(null);
      try {
        const res = await api.finalizeWorkflowRun(
          entry.runId,
          {
            action: "cleanup_worktrees",
            force: Boolean(confirmation),
            confirmationId: confirmation?.confirmationId,
          },
          { signal: cleanupRequestSignal(request) },
        );
        if (!cleanupRequest.isCurrent(request)) return;
        if (res.rooms) onRoomsUpdated?.(res.rooms);
        if (!res.ok) {
          setCleanupError(res.message || (isZh ? "清理失败" : "Cleanup failed"));
          return;
        }
        onNotice?.(res.message || (isZh ? "已清理工作流 worktree" : "Worktrees cleaned"));
        await onAfterMutation();
      } catch (err) {
        if (!cleanupRequest.isCurrent(request)) return;
        const latest = extractCleanupConfirmation(err);
        if (latest) {
          setCleanupConfirm({ runId: entry.runId, ...latest });
        } else {
          setCleanupError(formatWorktreeErrorMessage(err, isZh));
          await onAfterMutation();
        }
      } finally {
        if (cleanupRequest.finish(request)) setBusyCleanup(false);
      }
    },
    [
      entry.runId,
      entry.canCleanRun,
      cleanupConfirm,
      cleanupRequest,
      isZh,
      onRoomsUpdated,
      onNotice,
      onAfterMutation,
    ],
  );

  const statusBadge = runStatusBadge(entry.runStatus, entry.run?.activeGate);
  const liveItems: WorktreeItem[] = entry.roles
    .map((r) => r.liveItem)
    .filter((item): item is WorktreeItem => item !== null);

  const handleOpenRoleDiff = useCallback((item: WorktreeItem) => {
    setOpenDiffRole((prev) => (prev === item.role ? null : item.role));
  }, []);

  const renderRoleRow = (roleEntry: WorktreeTimelineRoleEntry) => {
    const roleMeta = worktreeRoleMeta(roleEntry.role, isZh);

    if (roleEntry.state === "live" && roleEntry.liveItem) {
      const liveItem = roleEntry.liveItem;
      const healthMeta = worktreeHealthMeta(liveItem.healthState, isZh);
      const probeState = getWorktreeChangedFilesProbeState(liveItem);
      const canInspectDiff =
        liveItem.exists && liveItem.healthState !== "missing_dir";
      const isDiffOpen = openDiffRole === roleEntry.role;
      const selectedFile = selectedFileByRole[roleEntry.role] ?? null;

      return (
        <div
          key={roleEntry.key}
          data-testid={`timeline-role-${entry.runId}-${roleEntry.role}`}
          className="space-y-2 rounded-lg border border-slate-200/90 bg-slate-50/55 px-3 py-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span
                className={`rounded border px-1.5 py-0.2 text-[10px] font-semibold ${roleMeta.badgeClass}`}
              >
                {roleMeta.label}
              </span>
              <span
                className={`rounded-full border px-2 py-0.2 text-[10px] font-medium ${healthMeta.badgeClass}`}
              >
                {healthMeta.label}
              </span>
              <span
                className="inline-flex max-w-[260px] items-center gap-1 truncate font-mono text-[10.5px] text-slate-700"
                title={roleEntry.branch}
              >
                <GitBranch className="h-3 w-3 shrink-0 text-slate-400" />
                <span className="truncate">{roleEntry.branch}</span>
              </span>
              {roleEntry.baseCommit && (
                <span className="rounded bg-slate-200/70 px-1.5 py-0.2 font-mono text-[10px] text-slate-600">
                  base {roleEntry.baseCommit.slice(0, 7)}
                </span>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <span className="font-mono text-[10px] tabular-nums text-slate-600">
                ↑{formatNullableMetric(liveItem.aheadCount, isZh)} ·{" "}
                {isZh ? "落后" : "-"}
                {formatNullableMetric(liveItem.behindMainCount, isZh)} ·{" "}
                {isZh ? "未提交" : "dirty "}
                {formatNullableMetric(liveItem.dirtyCount, isZh)} ·{" "}
                {probeState === "missing_dir"
                  ? isZh
                    ? "目录缺失"
                    : "missing"
                  : probeState === "unknown"
                    ? isZh
                      ? "文件未知"
                      : "files ?"
                    : isZh
                      ? `${liveItem.changedFiles.length} 文件`
                      : `${liveItem.changedFiles.length} files`}
              </span>
              {liveItem.overlappingFiles.length > 0 && (
                <span className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.2 text-[10px] font-semibold text-rose-700">
                  {isZh
                    ? `重叠 ${liveItem.overlappingFiles.length}`
                    : `Overlap ${liveItem.overlappingFiles.length}`}
                </span>
              )}
              {canInspectDiff && (
                <button
                  type="button"
                  data-testid={`timeline-diff-toggle-${entry.runId}-${roleEntry.role}`}
                  aria-expanded={isDiffOpen}
                  onClick={() => handleOpenRoleDiff(liveItem)}
                  className="inline-flex items-center gap-1 rounded border border-sky-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-sky-700 hover:bg-sky-50"
                >
                  <FileDiff className="h-3 w-3" />
                  <span>
                    {isDiffOpen
                      ? isZh
                        ? "收起 Diff"
                        : "Hide Diff"
                      : isZh
                        ? "查看 Diff"
                        : "Inspect Diff"}
                  </span>
                </button>
              )}
            </div>
          </div>

          {isDiffOpen && canInspectDiff && (
            <div className="border-t border-slate-200/75 pt-2">
              <WorktreeChangedFileList
                runId={liveItem.runId}
                role={liveItem.role}
                files={liveItem.changedFiles}
                overlappingFiles={liveItem.overlappingFiles}
                selectedFile={
                  selectedFile &&
                  liveItem.changedFiles.some((cf) => cf.path === selectedFile)
                    ? selectedFile
                    : null
                }
                onSelectFile={(file) =>
                  setSelectedFileByRole((prev) => ({ ...prev, [roleEntry.role]: file }))
                }
                probeState={probeState}
                diffRefreshToken={diffRefreshToken}
                onRetryProbe={onRetryProbe ? () => void onRetryProbe() : undefined}
                retryingProbe={retryingProbe}
                onCopy={onCopy}
                isZh={isZh}
              />
            </div>
          )}
        </div>
      );
    }

    if (roleEntry.state === "archived") {
      const badge = roleEntry.archiveBadge;
      const summary = roleEntry.archiveSummary;

      return (
        <div
          key={roleEntry.key}
          data-testid={`timeline-role-${entry.runId}-${roleEntry.role}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/75 bg-slate-50/45 px-3 py-2"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              className={`rounded border px-1.5 py-0.2 text-[10px] font-semibold ${roleMeta.badgeClass}`}
            >
              {roleMeta.label}
            </span>
            {badge && (
              <span
                data-testid={`timeline-archive-badge-${entry.runId}-${roleEntry.role}`}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.2 text-[10px] font-medium ${badge.badgeClass}`}
              >
                <Archive className="h-2.5 w-2.5" />
                <span>{badge.label}</span>
              </span>
            )}
            {badge?.detail && (
              <span
                data-testid={`timeline-archive-detail-${entry.runId}-${roleEntry.role}`}
                className="text-[10px] text-slate-500"
              >
                {badge.detail}
              </span>
            )}
            <span
              className="inline-flex max-w-[260px] items-center gap-1 truncate font-mono text-[10.5px] text-slate-600"
              title={roleEntry.branch}
            >
              <GitBranch className="h-3 w-3 shrink-0 text-slate-400" />
              <span className="truncate">{roleEntry.branch}</span>
            </span>
            {roleEntry.baseCommit && (
              <span className="rounded bg-slate-200/65 px-1.5 py-0.2 font-mono text-[10px] text-slate-500">
                base {roleEntry.baseCommit.slice(0, 7)}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-500">
            {summary?.headCommit && (
              <span title={summary.headCommit.subject}>
                HEAD {summary.headCommit.shortHash}
              </span>
            )}
            {summary?.aheadCount !== undefined && summary.aheadCount !== null && (
              <span>
                {isZh ? `提交 ${summary.aheadCount}` : `commits ${summary.aheadCount}`}
              </span>
            )}
            {summary?.changedFileCount !== undefined && (
              <span>
                {isZh ? `${summary.changedFileCount} 文件` : `${summary.changedFileCount} files`}
              </span>
            )}
            {!summary && (
              <span className="font-sans text-slate-400">
                {isZh ? "历史归档记录" : "Archived record"}
              </span>
            )}
            {roleEntry.cleanedAt && (
              <span>
                {isZh ? "清理于" : "cleaned"} {formatBeijingTimestamp(roleEntry.cleanedAt)}
              </span>
            )}
          </div>
        </div>
      );
    }

    // unknown_probe
    return (
      <div
        key={roleEntry.key}
        data-testid={`timeline-role-${entry.runId}-${roleEntry.role}`}
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-slate-50/45 px-3 py-2"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            className={`rounded border px-1.5 py-0.2 text-[10px] font-semibold ${roleMeta.badgeClass}`}
          >
            {roleMeta.label}
          </span>
          <span className="rounded-full border border-slate-200 bg-white px-2 py-0.2 text-[10px] font-medium text-slate-600">
            {roleEntry.probeNote || (isZh ? "状态待体检" : "Probe pending")}
          </span>
          <span
            className="inline-flex max-w-[260px] items-center gap-1 truncate font-mono text-[10.5px] text-slate-600"
            title={roleEntry.branch}
          >
            <GitBranch className="h-3 w-3 shrink-0 text-slate-400" />
            <span className="truncate">{roleEntry.branch}</span>
          </span>
        </div>
      </div>
    );
  };

  return (
    <article
      data-testid={`timeline-run-card-${entry.runId}`}
      className="space-y-3 rounded-xl border border-slate-200/90 bg-white p-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600">
              <FolderGit2 className="h-3 w-3 text-emerald-600" />
              <span>{entry.projectSlug}</span>
            </span>
            <span
              className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${statusBadge.className}`}
            >
              {statusBadge.label}
            </span>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
              {isZh ? `${entry.roles.length} 个工作树` : `${entry.roles.length} WTs`}
            </span>
            {entry.proposalTitle && (
              <span className="rounded-full border border-indigo-200/80 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-700">
                {entry.proposalTitle}
              </span>
            )}
          </div>

          <h3 className="text-[13.5px] font-semibold leading-snug text-slate-900">
            {entry.displayTitle}
          </h3>

          <div className="flex flex-wrap items-center gap-2 text-[10.5px] text-slate-500">
            <button
              type="button"
              onClick={() => onCopy(entry.runId, "Run ID")}
              className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.2 font-mono text-[10px] text-slate-500 hover:bg-slate-200/80"
            >
              <span>{entry.runId}</span>
              <Copy className="h-2.5 w-2.5" />
            </button>
            <span className="inline-flex items-center gap-1 font-mono tabular-nums">
              <Clock className="h-3 w-3 text-slate-400" />
              <span>
                {isZh ? "创建" : "Created"} {formatBeijingTimestamp(entry.createdAt, true)}
              </span>
            </span>
            {entry.updatedAt && (
              <span className="font-mono tabular-nums text-slate-400">
                {isZh ? "更新" : "Updated"} {formatBeijingTimestamp(entry.updatedAt)}
              </span>
            )}
            {entry.finalizedAt && (
              <span className="font-mono tabular-nums text-emerald-700">
                {isZh ? "总审" : "Finalized"} {formatBeijingTimestamp(entry.finalizedAt)}
              </span>
            )}
            {entry.latestCleanedAt && (
              <span className="font-mono tabular-nums text-slate-500">
                {isZh ? "归档" : "Archived"} {formatBeijingTimestamp(entry.latestCleanedAt)}
              </span>
            )}
          </div>
        </div>

        {/* Card Actions */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onOpenProjectRoom(entry.projectRoomId)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
          >
            <FolderOpen className="h-3 w-3 text-slate-400" />
            <span>{isZh ? "进母房" : "Project Room"}</span>
          </button>

          {entry.canCleanRun && (
            <button
              type="button"
              data-testid={`timeline-clean-run-${entry.runId}`}
              disabled={busyCleanup}
              onClick={() => void handleSafeCleanupRun()}
              title={
                isZh
                  ? "按整个工作流清理，将同时移除本工作流下前后端全部活跃 worktree"
                  : "Cleans all active backend & frontend worktrees for this workflow run"
              }
              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
            >
              {busyCleanup ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Trash2 className="h-3 w-3" />
              )}
              <span>{isZh ? "安全清理本工作流全部 WT" : "Safe Clean Run WTs"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Run Cleanup Error / Confirmation */}
      {cleanupError && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700"
        >
          {cleanupError}
        </div>
      )}

      {cleanupConfirm && cleanupConfirm.runId === entry.runId && (
        <div
          data-testid={`timeline-cleanup-confirm-${entry.runId}`}
          className="space-y-2 rounded-lg border border-red-300 bg-red-50 p-2.5 text-[11px] text-red-800"
        >
          <div className="font-semibold">
            {isZh
              ? "清理前安全告警（按工作流单位执行，将同时清理本工作流前后端全部活跃 worktree）："
              : "Cleanup safety warning (applies to all active backend & frontend worktrees of this run):"}
          </div>
          <ul className="list-disc space-y-0.5 pl-4 text-[10.5px]">
            {cleanupConfirm.warnings.map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setCleanupConfirm(null)}
              className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[10.5px] text-slate-700"
            >
              {isZh ? "取消" : "Cancel"}
            </button>
            <button
              type="button"
              disabled={busyCleanup}
              onClick={() => void handleSafeCleanupRun(cleanupConfirm)}
              className="rounded bg-red-600 px-2.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-red-700 disabled:opacity-50"
            >
              {isZh ? "我已确认，强制清理本工作流 WT" : "Confirm Force Clean"}
            </button>
          </div>
        </div>
      )}

      {/* Role Entries (Backend / Frontend) */}
      <div className="space-y-1.5">{entry.roles.map(renderRoleRow)}</div>

      {/* Embedded 5-Stage Work Review Panel */}
      {entry.run && (
        <WorktreeRunStagesPanel
          run={entry.run}
          items={liveItems}
          roleEntries={entry.roles}
          nowMs={nowMs}
          isZh={isZh}
          onRetryProbe={onRetryProbe}
          retryingProbe={retryingProbe}
          onOpenStageSubRoom={onOpenStageSubRoom}
          onOpenProjectRoom={onOpenProjectRoom}
          onOpenDiff={handleOpenRoleDiff}
        />
      )}
    </article>
  );
};

export const WorktreeTimelineView: React.FC<WorktreeTimelineViewProps> = ({
  model,
  range,
  projectSlugFilter,
  keyword,
  onProjectSlugFilterChange,
  onKeywordChange,
  onResetFilters,
  nowMs,
  diffRefreshToken,
  retryingProbe = false,
  isZh = true,
  onRetryProbe,
  onOpenStageSubRoom,
  onOpenProjectRoom,
  onCopy,
  onNotice,
  onRoomsUpdated,
  onAfterMutation,
  renderOrphanStrip,
}) => {
  const { stats } = model;
  const rangeLabel = formatWorktreeTimeRangeLabel(range, isZh);
  const hasSecondaryFilter =
    Boolean(projectSlugFilter) || Boolean(keyword.trim()) || range !== "all";

  return (
    <div data-testid="worktree-timeline-view" className="space-y-4">
      {/* Timeline Stats Summary + Project & Keyword Filters */}
      <div className="space-y-2.5 rounded-xl border border-slate-200/85 bg-white p-3">
        {/* Stats Summary Bar */}
        <div
          data-testid="worktree-timeline-stats"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-slate-700"
        >
          <span className="inline-flex items-center gap-1 font-semibold text-slate-900">
            <Calendar className="h-3.5 w-3.5 text-sky-600" />
            <span>{rangeLabel}</span>
          </span>
          <span className="text-slate-300">·</span>
          <span className="tabular-nums font-medium">
            {isZh
              ? `共 ${stats.totalWorktrees} 个工作树（${stats.totalRuns} 个工作流）`
              : `${stats.totalWorktrees} worktrees (${stats.totalRuns} runs)`}
          </span>
          <span className="text-slate-300">·</span>
          <span className="tabular-nums text-sky-700">
            {isZh ? `运行中 ${stats.running}` : `Running ${stats.running}`}
          </span>
          <span className="text-slate-300">·</span>
          <span className="tabular-nums text-amber-700">
            {isZh ? `待合入 ${stats.awaitingMerge}` : `Awaiting merge ${stats.awaitingMerge}`}
          </span>
          <span className="text-slate-300">·</span>
          <span className="tabular-nums text-emerald-700">
            {isZh ? `可清理 ${stats.cleanable}` : `Cleanable ${stats.cleanable}`}
          </span>
          <span className="text-slate-300">·</span>
          <span className="tabular-nums text-slate-600">
            {isZh ? `已归档清理 ${stats.archived}` : `Archived ${stats.archived}`}
          </span>
          {stats.attention > 0 && (
            <>
              <span className="text-slate-300">·</span>
              <span className="tabular-nums font-medium text-rose-700">
                {isZh ? `需关注 ${stats.attention}` : `Attention ${stats.attention}`}
              </span>
            </>
          )}
          {stats.unknownProbe > 0 && (
            <>
              <span className="text-slate-300">·</span>
              <span className="tabular-nums text-slate-500">
                {isZh ? `待体检 ${stats.unknownProbe}` : `Unconfirmed ${stats.unknownProbe}`}
              </span>
            </>
          )}
        </div>

        {/* Project & Keyword Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600">
            <span className="shrink-0">{isZh ? "项目" : "Project"}</span>
            <select
              data-testid="timeline-project-filter"
              aria-label={isZh ? "按项目筛选时间线" : "Filter timeline by project"}
              value={projectSlugFilter}
              onChange={(e) => onProjectSlugFilterChange(e.target.value)}
              className="h-8 rounded-lg border border-slate-200 bg-slate-50/70 px-2 text-[11.5px] text-slate-800 outline-none focus:border-sky-400 focus:bg-white"
            >
              <option value="">
                {isZh
                  ? `全部项目 (${model.availableProjects.length})`
                  : `All projects (${model.availableProjects.length})`}
              </option>
              {model.availableProjects.map((proj) => (
                <option key={proj.projectSlug} value={proj.projectSlug}>
                  {proj.projectSlug} ({proj.runCount})
                </option>
              ))}
            </select>
          </label>

          <div className="relative min-w-[210px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              data-testid="timeline-keyword-input"
              value={keyword}
              onChange={(e) => onKeywordChange(e.target.value)}
              placeholder={
                isZh
                  ? "按标题、提案名、提案编号、分支名或 Run ID 过滤…"
                  : "Filter by title, proposal, branch, or Run ID…"
              }
              aria-label={isZh ? "时间线关键词过滤" : "Filter timeline by keyword"}
              className="h-8 w-full rounded-lg border border-slate-200 bg-slate-50/60 pl-8 pr-7 text-[11.5px] text-slate-800 outline-none placeholder:text-slate-400 focus:border-sky-400 focus:bg-white"
            />
            {keyword && (
              <button
                type="button"
                aria-label={isZh ? "清空关键词" : "Clear keyword"}
                onClick={() => onKeywordChange("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-600"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {hasSecondaryFilter && (
            <button
              type="button"
              data-testid="timeline-reset-filters"
              onClick={onResetFilters}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{isZh ? "重置筛选" : "Reset"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Time-Bucketed Run Cards */}
      {model.buckets.length === 0 ? (
        <div
          data-testid="worktree-timeline-empty"
          className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-10 text-center"
        >
          <History className="mx-auto h-8 w-8 text-slate-300" />
          <div className="mt-2.5 text-[13px] font-semibold text-slate-700">
            {isZh
              ? `${rangeLabel} 内暂无匹配的 Worktree 记录`
              : `No worktree records found for ${rangeLabel}`}
          </div>
          <div className="mx-auto mt-1 max-w-md text-[11.5px] text-slate-400">
            {isZh
              ? "可切换至「全部时间」或清空项目与关键词筛选，以查看全部活跃与已归档历史工作树。"
              : "Switch to All Time or clear filters to inspect all active and archived worktrees."}
          </div>
          {hasSecondaryFilter && (
            <button
              type="button"
              onClick={onResetFilters}
              className="mt-3 rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              {isZh ? "查看全部时间记录" : "Show all time"}
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          {model.buckets.map((bucket) => (
            <section
              key={bucket.id}
              data-testid={`timeline-bucket-${bucket.id}`}
              className="space-y-2.5"
            >
              <div className="flex items-center justify-between gap-2 px-1">
                <h2 className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-800">
                  <Calendar className="h-3.5 w-3.5 text-slate-400" />
                  <span>{bucket.label}</span>
                </h2>
                <span className="font-mono text-[10.5px] tabular-nums text-slate-400">
                  {isZh
                    ? `${bucket.worktreeCount} 个工作树 · ${bucket.runCount} 个工作流`
                    : `${bucket.worktreeCount} WTs · ${bucket.runCount} runs`}
                </span>
              </div>

              <div className="space-y-3">
                {bucket.entries.map((entry) => (
                  <TimelineRunCard
                    key={entry.runId}
                    entry={entry}
                    cleanupScope={projectSlugFilter}
                    nowMs={nowMs}
                    diffRefreshToken={diffRefreshToken}
                    retryingProbe={retryingProbe}
                    isZh={isZh}
                    onRetryProbe={onRetryProbe}
                    onOpenStageSubRoom={onOpenStageSubRoom}
                    onOpenProjectRoom={onOpenProjectRoom}
                    onCopy={onCopy}
                    onNotice={onNotice}
                    onRoomsUpdated={onRoomsUpdated}
                    onAfterMutation={onAfterMutation}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* Orphan Residuals Section (independent of time window stats) */}
      {model.orphanProjects.length > 0 && (
        <section
          data-testid="timeline-orphans-section"
          className="space-y-2 rounded-xl border border-amber-200/80 bg-amber-50/35 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-semibold text-amber-900">
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
              <span>
                {isZh
                  ? `孤儿残留与空壳目录 (${model.totalOrphanCount})`
                  : `Orphan & Empty Dirs (${model.totalOrphanCount})`}
              </span>
            </span>
            <span className="text-[10.5px] font-normal text-amber-700">
              {isZh
                ? "无可靠创建时间，独立展示，不计入时间窗产出统计"
                : "No reliable creation time; shown separately from time-window stats"}
            </span>
          </div>

          <div className="space-y-2">
            {model.orphanProjects.map((proj) => (
              <div key={proj.projectRoot} className="space-y-1">
                <div className="px-0.5 font-mono text-[10.5px] font-medium text-slate-600">
                  {proj.projectSlug} · {proj.projectRoot}
                </div>
                {renderOrphanStrip(proj, projectSlugFilter)}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
