import React, { useEffect, useMemo, useState } from "react";
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileCode2,
  FileDiff,
  FileText,
  FolderOpen,
  GitBranch,
  History,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import type {
  WorkflowReviewRecord,
  WorkflowRunState,
  WorkflowStageAttempt,
  WorkflowStageId,
  WorkflowStageRuntimeState,
  WorkflowWorktreeArchiveFields,
  WorktreeItem,
  WorktreeRole,
} from "../../api";
import { WORKFLOW_STAGE_ORDER } from "../../utils/workflow-overview-model";
import {
  STAGE_META,
  formatDurationMs,
  getWorkflowBotSignoff,
  stageStatusVisual,
} from "./workflow-view-helpers";
import {
  formatBeijingTimestamp,
  parseIsoTimestampMs,
  resolveWorktreeArchiveBadge,
  resolveWorktreeRoleState,
  type WorktreeTimelineRoleEntry,
  type WorktreeTimelineSnapshotMeta,
} from "./worktree-timeline-model";
import { worktreeHealthMeta } from "./WorktreeStatusCard";

export interface WorktreeRunStagesPanelProps {
  run: WorkflowRunState;
  items: readonly WorktreeItem[];
  nowMs: number;
  isZh: boolean;
  onOpenStageSubRoom: (roomId: string) => void;
  onOpenProjectRoom: (roomId: string) => void;
  onOpenDiff: (item: WorktreeItem) => void;
  defaultExpanded?: boolean;
  initialStage?: WorkflowStageId | null;
  roleEntries?: readonly WorktreeTimelineRoleEntry[];
  snapshotMeta?: WorktreeTimelineSnapshotMeta;
  projectCovered?: boolean;
  onRetryProbe?: () => void | Promise<void>;
  retryingProbe?: boolean;
}

type WorkflowWorktreeInfoCompat = NonNullable<
  WorkflowRunState["worktrees"]["backend"]
> &
  WorkflowWorktreeArchiveFields;

export interface StageDurationSummary {
  totalMs: number;
  hasValidDuration: boolean;
  firstStartedAt: string | null;
  lastCompletedAt: string | null;
  isRunning: boolean;
}

export function computeStageDurationSummary(
  stage: WorkflowStageRuntimeState | undefined,
  nowMs: number,
): StageDurationSummary {
  if (!stage || !Array.isArray(stage.attempts) || stage.attempts.length === 0) {
    return {
      totalMs: 0,
      hasValidDuration: false,
      firstStartedAt: null,
      lastCompletedAt: null,
      isRunning: stage?.status === "running",
    };
  }

  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  let totalMs = 0;
  let hasValidDuration = false;
  let firstStartedAt: string | null = null;
  let firstStartMs = Number.POSITIVE_INFINITY;
  let lastCompletedAt: string | null = null;
  let lastCompletedMs = Number.NEGATIVE_INFINITY;
  let isRunning = false;

  for (const attempt of stage.attempts) {
    const startMs = parseIsoTimestampMs(attempt.startedAt);
    if (startMs === null) continue;
    if (startMs < firstStartMs) {
      firstStartMs = startMs;
      firstStartedAt = attempt.startedAt;
    }

    const endMs = parseIsoTimestampMs(attempt.completedAt);
    if (endMs !== null) {
      if (endMs > lastCompletedMs) {
        lastCompletedMs = endMs;
        lastCompletedAt = attempt.completedAt;
      }
      const delta = endMs - startMs;
      if (delta >= 0) {
        totalMs += delta;
        hasValidDuration = true;
      }
    } else if (attempt.outcome === "running" || stage.status === "running") {
      isRunning = true;
      const delta = Math.max(0, safeNow - startMs);
      totalMs += delta;
      hasValidDuration = true;
    }
  }

  return {
    totalMs,
    hasValidDuration,
    firstStartedAt,
    lastCompletedAt,
    isRunning,
  };
}

export function getLatestStageAttempt(
  stage: WorkflowStageRuntimeState | undefined,
): WorkflowStageAttempt | null {
  if (!stage || !Array.isArray(stage.attempts) || stage.attempts.length === 0) {
    return null;
  }
  return stage.attempts[stage.attempts.length - 1] ?? null;
}

export function getUniqueSupersededSubRoomIds(
  stage: WorkflowStageRuntimeState | undefined,
): string[] {
  if (!stage || !Array.isArray(stage.supersededSubRoomIds)) return [];
  const activeId = stage.activeSubRoomId?.trim() || null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawId of stage.supersededSubRoomIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || id === activeId || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function countReviewSeverities(review: WorkflowReviewRecord): {
  p0: number;
  p1: number;
  p2: number;
} {
  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  if (Array.isArray(review.findings)) {
    for (const f of review.findings) {
      if (f.severity === "P0") p0 += 1;
      else if (f.severity === "P1") p1 += 1;
      else if (f.severity === "P2") p2 += 1;
    }
  }
  return { p0, p1, p2 };
}

function stageLabelEn(stageId: WorkflowStageId): { label: string; shortLabel: string } {
  switch (stageId) {
    case "research":
      return { label: "Research", shortLabel: "Research" };
    case "backend":
      return { label: "Backend Dev", shortLabel: "Backend" };
    case "frontend":
      return { label: "Frontend Dev", shortLabel: "Frontend" };
    case "review":
      return { label: "Code Review", shortLabel: "Review" };
    case "summary":
      return { label: "Final Summary", shortLabel: "Summary" };
  }
}

export const WorktreeRunStagesPanel: React.FC<WorktreeRunStagesPanelProps> = ({
  run,
  items,
  nowMs,
  isZh,
  onOpenStageSubRoom,
  onOpenProjectRoom,
  onOpenDiff,
  defaultExpanded = false,
  initialStage = null,
  roleEntries,
  snapshotMeta,
  projectCovered = false,
  onRetryProbe,
  retryingProbe = false,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [focusedStage, setFocusedStage] = useState<WorkflowStageId | null>(initialStage);
  const [contractOpen, setContractOpen] = useState(false);
  const [openSupersededByStage, setOpenSupersededByStage] = useState<
    Partial<Record<WorkflowStageId, boolean>>
  >({});
  const [openReviewFindingsRound, setOpenReviewFindingsRound] = useState<
    Record<number, boolean>
  >({});
  const [openArchiveFilesRole, setOpenArchiveFilesRole] = useState<
    Partial<Record<WorktreeRole, boolean>>
  >({});

  // Reset transient fold state when switching to a different run
  useEffect(() => {
    setContractOpen(false);
    setOpenSupersededByStage({});
    setOpenReviewFindingsRound({});
    setOpenArchiveFilesRole({});
    setFocusedStage(initialStage);
  }, [run.runId, initialStage]);

  const liveItemByRole = useMemo(() => {
    const map = new Map<WorktreeRole, WorktreeItem>();
    for (const item of items) {
      if (item.runId === run.runId) {
        map.set(item.role, item);
      }
    }
    return map;
  }, [items, run.runId]);

  const roleEntryByRole = useMemo(() => {
    const map = new Map<WorktreeRole, WorktreeTimelineRoleEntry>();
    if (roleEntries) {
      for (const entry of roleEntries) {
        if (entry.runId === run.runId) {
          map.set(entry.role, entry);
        }
      }
    }
    return map;
  }, [roleEntries, run.runId]);

  const botSignoff = useMemo(() => getWorkflowBotSignoff(run), [run]);

  const handleStagePillClick = (stageId: WorkflowStageId) => {
    if (!expanded) {
      setExpanded(true);
      setFocusedStage(stageId);
      return;
    }
    if (focusedStage === stageId) {
      setFocusedStage(null);
    } else {
      setFocusedStage(stageId);
    }
  };

  const visibleStages: WorkflowStageId[] = focusedStage
    ? [focusedStage]
    : [...WORKFLOW_STAGE_ORDER];

  const renderRoleWorktreeSection = (role: WorktreeRole) => {
    const rawWt = run.worktrees?.[role] as WorkflowWorktreeInfoCompat | null | undefined;
    if (!rawWt || rawWt.status === "skipped") {
      return (
        <div className="rounded-md border border-slate-200/70 bg-slate-50/70 px-2.5 py-1.5 text-[11px] text-slate-500">
          {rawWt?.skipReason
            ? isZh
              ? `未启用独立 worktree：${rawWt.skipReason}`
              : `Worktree skipped: ${rawWt.skipReason}`
            : isZh
              ? "本阶段未创建独立 worktree。"
              : "No isolated worktree for this stage."}
        </div>
      );
    }

    const preResolved = roleEntryByRole.get(role);
    const resolved = preResolved
      ? {
          state: preResolved.state,
          liveItem: preResolved.liveItem,
          cleanedAt: preResolved.cleanedAt,
          archiveSummary: preResolved.archiveSummary,
          archiveBadge: preResolved.archiveBadge,
          probeNote: preResolved.probeNote,
        }
      : resolveWorktreeRoleState({
          run,
          role,
          liveItem: liveItemByRole.get(role) ?? null,
          projectCovered,
          snapshotMeta,
          isZh,
        });

    if (resolved?.state === "live" && resolved.liveItem) {
      const liveItem = resolved.liveItem;
      const health = worktreeHealthMeta(liveItem.healthState, isZh);
      const canOpenLiveDiff =
        liveItem.exists && liveItem.healthState !== "missing_dir";
      return (
        <div
          data-testid={`stage-worktree-live-${role}`}
          className="space-y-1.5 rounded-md border border-slate-200 bg-slate-50/80 px-2.5 py-2 text-[11px]"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span
                className={`rounded-full border px-1.5 py-0.2 text-[10px] font-medium ${health.badgeClass}`}
              >
                {health.label}
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-slate-700">
                <GitBranch className="h-3 w-3 text-slate-400" />
                <span className="truncate">{liveItem.branch}</span>
              </span>
              {liveItem.baseCommit?.shortHash && (
                <span className="rounded bg-slate-200/70 px-1 py-0.2 font-mono text-[10px] text-slate-600">
                  base {liveItem.baseCommit.shortHash}
                </span>
              )}
            </div>

            {canOpenLiveDiff && (
              <button
                type="button"
                data-testid={`stage-open-diff-${role}`}
                onClick={() => onOpenDiff(liveItem)}
                className="inline-flex items-center gap-1 rounded border border-sky-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-sky-700 hover:bg-sky-50"
              >
                <FileDiff className="h-3 w-3" />
                <span>{isZh ? "查看实时 Diff" : "Inspect Diff"}</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-600">
            <span>
              {isZh ? "领先" : "Ahead"}:{" "}
              {liveItem.aheadCount ?? (isZh ? "未知" : "?")}
            </span>
            <span>
              {isZh ? "落后" : "Behind"}:{" "}
              {liveItem.behindMainCount ?? (isZh ? "未知" : "?")}
            </span>
            <span>
              {isZh ? "未提交" : "Dirty"}:{" "}
              {liveItem.dirtyCount ?? (isZh ? "未知" : "?")}
            </span>
            <span>
              {isZh ? "改动文件" : "Files"}:{" "}
              {liveItem.dirtyCount === null && liveItem.changedFiles.length === 0
                ? isZh
                  ? "未知"
                  : "?"
                : liveItem.changedFiles.length}
            </span>
            {liveItem.overlappingFiles.length > 0 && (
              <span className="font-semibold text-rose-700">
                {isZh
                  ? `重叠 ${liveItem.overlappingFiles.length}`
                  : `Overlap ${liveItem.overlappingFiles.length}`}
              </span>
            )}
          </div>
        </div>
      );
    }

    if (!resolved || resolved.state === "unknown_probe") {
      const probeNote =
        resolved?.probeNote ||
        (isZh ? "尚未获取该项目实时体检" : "Live probe not loaded for this project");
      return (
        <div
          data-testid={`stage-worktree-unknown-${role}`}
          className="space-y-1.5 rounded-md border border-amber-200/80 bg-amber-50/45 px-2.5 py-2 text-[11px]"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-white px-2 py-0.2 text-[10px] font-medium text-amber-800">
                <span>{probeNote}</span>
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-slate-700">
                <GitBranch className="h-3 w-3 text-slate-400" />
                <span>{rawWt.branch}</span>
              </span>
              {rawWt.baseCommit && (
                <span className="rounded bg-slate-200/65 px-1 py-0.2 font-mono text-[10px] text-slate-500">
                  base {rawWt.baseCommit.slice(0, 7)}
                </span>
              )}
            </div>

            {onRetryProbe && (
              <button
                type="button"
                data-testid={`stage-retry-probe-${role}`}
                disabled={retryingProbe}
                onClick={() => void onRetryProbe()}
                className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10.5px] font-medium text-amber-900 hover:bg-amber-50 disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3 w-3 ${retryingProbe ? "animate-spin" : ""}`}
                />
                <span>{isZh ? "重试体检" : "Retry probe"}</span>
              </button>
            )}
          </div>
          <div className="text-[11px] text-slate-600">
            {isZh
              ? "实时体检未完成或已过期，暂不判定为已归档，请待体检恢复或点击重试。"
              : "Live probe is unavailable or stale; status is not treated as archived. Retry probe to confirm."}
          </div>
        </div>
      );
    }

    // Confirmed archived / cleaned worktree (explicit cleaned OR trustworthy covered terminal run)
    const archiveSummary = resolved.archiveSummary ?? rawWt.archiveSummary;
    const cleanedAt =
      resolved.cleanedAt ??
      (typeof rawWt.cleanedAt === "string" && rawWt.cleanedAt.trim()
        ? rawWt.cleanedAt.trim()
        : undefined);
    const badge =
      resolved.archiveBadge ??
      resolveWorktreeArchiveBadge(run.status, archiveSummary, isZh);
    const sampleFiles = archiveSummary?.changedFilesSample ?? [];
    const showFiles = Boolean(openArchiveFilesRole[role]);

    return (
      <div
        data-testid={`stage-worktree-archived-${role}`}
        className="space-y-1.5 rounded-md border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 text-[11px]"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.2 text-[10px] font-medium ${badge.badgeClass}`}
          >
            <Archive className="h-2.5 w-2.5" />
            <span>{badge.label}</span>
          </span>
          {badge.detail && (
            <span
              data-testid={`stage-archive-detail-${role}`}
              className="text-[10px] text-slate-500"
            >
              {badge.detail}
            </span>
          )}
          <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-slate-600">
            <GitBranch className="h-3 w-3 text-slate-400" />
            <span>{rawWt.branch}</span>
          </span>
          {rawWt.baseCommit && (
            <span className="rounded bg-slate-200/65 px-1 py-0.2 font-mono text-[10px] text-slate-500">
              base {rawWt.baseCommit.slice(0, 7)}
            </span>
          )}
          {cleanedAt && (
            <span className="text-[10px] text-slate-400">
              {isZh ? "清理于" : "Cleaned"} {formatBeijingTimestamp(cleanedAt, true)}
            </span>
          )}
        </div>

        {archiveSummary ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-600">
              {archiveSummary.headCommit && (
                <span title={archiveSummary.headCommit.subject}>
                  HEAD {archiveSummary.headCommit.shortHash}
                </span>
              )}
              {archiveSummary.aheadCount !== undefined && archiveSummary.aheadCount !== null && (
                <span>
                  {isZh
                    ? `归档提交 ${archiveSummary.aheadCount}`
                    : `Commits ${archiveSummary.aheadCount}`}
                </span>
              )}
              {archiveSummary.changedFileCount !== undefined && (
                <span>
                  {isZh
                    ? `改动文件 ${archiveSummary.changedFileCount}`
                    : `Changed files ${archiveSummary.changedFileCount}`}
                </span>
              )}
            </div>

            {sampleFiles.length > 0 && (
              <div>
                <button
                  type="button"
                  aria-expanded={showFiles}
                  onClick={() =>
                    setOpenArchiveFilesRole((prev) => ({
                      ...prev,
                      [role]: !prev[role],
                    }))
                  }
                  className="inline-flex items-center gap-1 text-[10.5px] font-medium text-slate-600 hover:text-slate-900"
                >
                  {showFiles ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                  <FileCode2 className="h-3 w-3 text-slate-400" />
                  <span>
                    {isZh
                      ? `归档改动文件样本 (${sampleFiles.length}${
                          archiveSummary.changedFileCount &&
                          archiveSummary.changedFileCount > sampleFiles.length
                            ? ` / 共 ${archiveSummary.changedFileCount}`
                            : ""
                        })`
                      : `Archived file sample (${sampleFiles.length})`}
                  </span>
                </button>
                {showFiles && (
                  <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto rounded border border-slate-200/80 bg-white px-2 py-1.5 font-mono text-[10px] text-slate-600">
                    {sampleFiles.map((filePath) => (
                      <li key={filePath} className="truncate" title={filePath}>
                        {filePath}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="text-[11px] text-slate-500">
            {isZh
              ? "历史工作树已清理归档，可进子房查看原交付记录"
              : "Historical worktree archived; open the stage sub-room to view original delivery records."}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid={`worktree-run-stages-panel-${run.runId}`}
      className="space-y-2 rounded-lg border border-slate-200/85 bg-slate-50/55 p-2.5"
    >
      {/* Compact 5-Stage Pipeline Strip Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={isZh ? "5 阶段管线总览" : "5-stage pipeline overview"}
          className="flex flex-wrap items-center gap-1"
        >
          {WORKFLOW_STAGE_ORDER.map((stageId, idx) => {
            const stage = run.stages?.[stageId];
            const vis = stageStatusVisual(stage?.status ?? "pending", stage?.queueReason, "xs");
            const latestAttempt = getLatestStageAttempt(stage);
            const dur = computeStageDurationSummary(stage, nowMs);
            const isSelected = expanded && focusedStage === stageId;
            const shortLabel = isZh
              ? STAGE_META[stageId].shortLabel
              : stageLabelEn(stageId).shortLabel;
            const attemptCount = stage?.attempts?.length ?? 0;

            return (
              <React.Fragment key={stageId}>
                {idx > 0 && (
                  <span aria-hidden="true" className="text-[10px] text-slate-300">
                    →
                  </span>
                )}
                <button
                  type="button"
                  data-testid={`stage-pill-${run.runId}-${stageId}`}
                  aria-pressed={isSelected}
                  onClick={() => handleStagePillClick(stageId)}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition ${
                    isSelected
                      ? "border-sky-500 bg-sky-50 text-sky-900 ring-1 ring-sky-300"
                      : `${vis.pillClass} hover:border-slate-300`
                  }`}
                >
                  {vis.icon}
                  <span>{shortLabel}</span>
                  {latestAttempt?.model && (
                    <span className="max-w-[92px] truncate rounded bg-white/75 px-1 font-mono text-[9.5px] text-slate-600">
                      {latestAttempt.model}
                    </span>
                  )}
                  {attemptCount > 1 && (
                    <span className="rounded bg-slate-200/75 px-1 font-mono text-[9.5px] text-slate-600">
                      ×{attemptCount}
                    </span>
                  )}
                  {dur.hasValidDuration && (
                    <span className="font-mono text-[9.5px] tabular-nums text-slate-500">
                      {formatDurationMs(dur.totalMs)}
                    </span>
                  )}
                </button>
              </React.Fragment>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {expanded && focusedStage && (
            <button
              type="button"
              onClick={() => setFocusedStage(null)}
              className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-slate-600 hover:bg-slate-50"
            >
              {isZh ? "查看全部 5 阶段" : "All 5 Stages"}
            </button>
          )}
          <button
            type="button"
            data-testid={`stages-toggle-${run.runId}`}
            aria-expanded={expanded}
            onClick={() => {
              setExpanded((prev) => {
                if (prev) setFocusedStage(null);
                return !prev;
              });
            }}
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-50"
          >
            {expanded ? (
              <ChevronDown className="h-3 w-3 text-slate-500" />
            ) : (
              <ChevronRight className="h-3 w-3 text-slate-500" />
            )}
            <span>
              {expanded
                ? isZh
                  ? "收起阶段工作"
                  : "Hide Stages"
                : isZh
                  ? "展开阶段工作"
                  : "Expand Stages"}
            </span>
          </button>
        </div>
      </div>

      {/* Expanded 5-Stage Detailed Work Review */}
      {expanded && (
        <div
          data-testid={`stages-detail-${run.runId}`}
          className="space-y-2 border-t border-slate-200/80 pt-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-slate-500">
            <span>
              {isZh
                ? `工作流 ${run.runId} · 共 ${WORKFLOW_STAGE_ORDER.length} 个阶段`
                : `Workflow ${run.runId} · ${WORKFLOW_STAGE_ORDER.length} stages`}
            </span>
            <button
              type="button"
              data-testid={`stages-open-project-room-${run.runId}`}
              onClick={() => onOpenProjectRoom(run.projectRoomId)}
              className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-50"
            >
              <FolderOpen className="h-3 w-3 text-slate-400" />
              <span>{isZh ? "进入项目母房" : "Open Project Room"}</span>
            </button>
          </div>

          <div className="space-y-2">
            {visibleStages.map((stageId) => {
              const stage = run.stages?.[stageId];
              const vis = stageStatusVisual(stage?.status ?? "pending", stage?.queueReason, "xs");
              const latestAttempt = getLatestStageAttempt(stage);
              const dur = computeStageDurationSummary(stage, nowMs);
              const supersededIds = getUniqueSupersededSubRoomIds(stage);
              const supersededOpen = Boolean(openSupersededByStage[stageId]);
              const stageTitle = isZh
                ? STAGE_META[stageId].label
                : stageLabelEn(stageId).label;
              const attemptCount = stage?.attempts?.length ?? 0;

              return (
                <section
                  key={stageId}
                  data-testid={`stage-card-${run.runId}-${stageId}`}
                  className="space-y-2 rounded-lg border border-slate-200/90 bg-white p-2.5"
                >
                  {/* Stage Card Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-slate-800">
                        {vis.icon}
                        <span>{stageTitle}</span>
                      </span>
                      <span
                        className={`rounded-full border px-1.5 py-0.2 text-[10px] font-medium ${vis.badgeClass}`}
                      >
                        {vis.label}
                      </span>
                      {latestAttempt?.model && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.2 font-mono text-[10px] text-slate-700">
                          {latestAttempt.model}
                          {latestAttempt.effort ? ` · ${latestAttempt.effort}` : ""}
                        </span>
                      )}
                      {attemptCount > 0 && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.2 font-mono text-[10px] text-slate-500">
                          {isZh ? `${attemptCount} 次尝试` : `${attemptCount} attempts`}
                        </span>
                      )}
                      {dur.hasValidDuration && (
                        <span className="inline-flex items-center gap-0.5 font-mono text-[10px] tabular-nums text-slate-500">
                          <Clock className="h-2.5 w-2.5 text-slate-400" />
                          <span>{formatDurationMs(dur.totalMs)}</span>
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      {stage?.activeSubRoomId && (
                        <button
                          type="button"
                          data-testid={`stage-open-subroom-${run.runId}-${stageId}`}
                          onClick={() => onOpenStageSubRoom(stage.activeSubRoomId!)}
                          className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-100"
                        >
                          <ExternalLink className="h-3 w-3 text-slate-500" />
                          <span>{isZh ? "进入阶段子房" : "Open Sub-room"}</span>
                        </button>
                      )}
                      {supersededIds.length > 0 && (
                        <button
                          type="button"
                          data-testid={`stage-superseded-toggle-${run.runId}-${stageId}`}
                          aria-expanded={supersededOpen}
                          onClick={() =>
                            setOpenSupersededByStage((prev) => ({
                              ...prev,
                              [stageId]: !prev[stageId],
                            }))
                          }
                          className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600 hover:bg-slate-50"
                        >
                          <History className="h-3 w-3 text-slate-400" />
                          <span>
                            {isZh
                              ? `历次子房 (${supersededIds.length})`
                              : `Previous (${supersededIds.length})`}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Start / End Timestamps */}
                  {dur.firstStartedAt && (
                    <div className="text-[10px] text-slate-400">
                      {isZh ? "起止时间：" : "Window: "}
                      <span className="font-mono">
                        {formatBeijingTimestamp(dur.firstStartedAt, true)}
                        {" -> "}
                        {dur.lastCompletedAt
                          ? formatBeijingTimestamp(dur.lastCompletedAt, true)
                          : dur.isRunning
                            ? isZh
                              ? "进行中"
                              : "running"
                            : "--"}
                      </span>
                    </div>
                  )}

                  {/* Collapsed Superseded Sub-Rooms */}
                  {supersededOpen && supersededIds.length > 0 && (
                    <div
                      data-testid={`stage-superseded-list-${run.runId}-${stageId}`}
                      className="flex flex-wrap items-center gap-1.5 rounded-md border border-slate-200/80 bg-slate-50 px-2 py-1.5 text-[10.5px]"
                    >
                      <span className="text-slate-500">
                        {isZh ? "历史返修/接替子房：" : "Superseded sub-rooms:"}
                      </span>
                      {supersededIds.map((subId, i) => (
                        <button
                          key={subId}
                          type="button"
                          data-testid={`stage-superseded-room-${subId}`}
                          onClick={() => onOpenStageSubRoom(subId)}
                          className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-700 hover:border-sky-300 hover:text-sky-700"
                        >
                          <span>
                            {isZh ? `历史 #${i + 1}` : `#${i + 1}`} ({subId.slice(-6)})
                          </span>
                          <ExternalLink className="h-2.5 w-2.5" />
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Stage-Specific Body */}
                  {stageId === "research" && (
                    <div className="space-y-1.5">
                      {stage?.latestOutputExcerpt ? (
                        <div className="whitespace-pre-wrap break-words rounded-md bg-slate-50 px-2.5 py-2 text-[11.5px] leading-relaxed text-slate-700">
                          {stage.latestOutputExcerpt}
                        </div>
                      ) : (
                        <div className="text-[11px] text-slate-400">
                          {isZh ? "暂无调研产出摘要。" : "No research excerpt yet."}
                        </div>
                      )}

                      {stage?.contractText && (
                        <div>
                          <button
                            type="button"
                            data-testid={`stage-contract-toggle-${run.runId}`}
                            aria-expanded={contractOpen}
                            onClick={() => setContractOpen((v) => !v)}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-700 hover:text-sky-900"
                          >
                            {contractOpen ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            <FileText className="h-3 w-3" />
                            <span>
                              {contractOpen
                                ? isZh
                                  ? "收起调研契约全文"
                                  : "Hide Research Contract"
                                : isZh
                                  ? "查看调研契约全文"
                                  : "View Research Contract"}
                            </span>
                          </button>
                          {contractOpen && (
                            <pre
                              data-testid={`stage-contract-body-${run.runId}`}
                              className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-slate-200 bg-slate-50 p-2.5 font-mono text-[10.5px] leading-relaxed text-slate-700"
                            >
                              {stage.contractText}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {(stageId === "backend" || stageId === "frontend") && (
                    <div className="space-y-2">
                      {stage?.latestOutputExcerpt ? (
                        <div className="whitespace-pre-wrap break-words rounded-md bg-slate-50 px-2.5 py-2 text-[11.5px] leading-relaxed text-slate-700">
                          {stage.latestOutputExcerpt}
                        </div>
                      ) : (
                        <div className="text-[11px] text-slate-400">
                          {stage?.status === "skipped"
                            ? isZh
                              ? "该端开发已跳过。"
                              : "Stage skipped."
                            : isZh
                              ? "暂无交付摘要。"
                              : "No delivery excerpt yet."}
                        </div>
                      )}
                      {renderRoleWorktreeSection(stageId)}
                    </div>
                  )}

                  {stageId === "review" && (
                    <div className="space-y-2">
                      {Array.isArray(run.reviews) && run.reviews.length > 0 ? (
                        <div className="space-y-1.5">
                          {run.reviews.map((rev) => {
                            const sev = countReviewSeverities(rev);
                            const passed =
                              rev.verdict === "PASS" || rev.verdict === "PASS_WITH_NOTES";
                            const verdictLabel =
                              rev.verdict === "PASS"
                                ? isZh
                                  ? "通过"
                                  : "Pass"
                                : rev.verdict === "PASS_WITH_NOTES"
                                  ? isZh
                                    ? "带备注通过"
                                    : "Pass w/ Notes"
                                  : isZh
                                    ? "打回返修"
                                    : "Changes Requested";
                            const findingsOpen = Boolean(openReviewFindingsRound[rev.round]);
                            const findingsCount = Array.isArray(rev.findings)
                              ? rev.findings.length
                              : 0;

                            return (
                              <div
                                key={`${rev.round}-${rev.recordedAt}`}
                                data-testid={`review-round-${run.runId}-${rev.round}`}
                                className="space-y-1 rounded-md border border-slate-200/80 bg-slate-50/75 px-2.5 py-2 text-[11px]"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-mono text-[10.5px] font-semibold text-slate-700">
                                      {isZh ? `第 ${rev.round} 轮` : `Round ${rev.round}`}
                                    </span>
                                    <span
                                      className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.2 text-[10px] font-semibold ${
                                        passed
                                          ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                                          : "border-rose-200 bg-rose-50 text-rose-700"
                                      }`}
                                    >
                                      {passed ? (
                                        <CheckCircle2 className="h-2.5 w-2.5" />
                                      ) : (
                                        <XCircle className="h-2.5 w-2.5" />
                                      )}
                                      <span>{verdictLabel}</span>
                                    </span>
                                    <span className="inline-flex items-center gap-1 font-mono text-[10px]">
                                      <span className="rounded bg-red-50 px-1 py-0.2 text-red-700">
                                        P0:{sev.p0}
                                      </span>
                                      <span className="rounded bg-amber-50 px-1 py-0.2 text-amber-800">
                                        P1:{sev.p1}
                                      </span>
                                      <span className="rounded bg-slate-200/75 px-1 py-0.2 text-slate-600">
                                        P2:{sev.p2}
                                      </span>
                                    </span>
                                  </div>
                                  {rev.recordedAt && (
                                    <span className="font-mono text-[10px] text-slate-400">
                                      {formatBeijingTimestamp(rev.recordedAt, true)}
                                    </span>
                                  )}
                                </div>

                                {rev.summary && (
                                  <div className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-700">
                                    {rev.summary}
                                  </div>
                                )}

                                {findingsCount > 0 && (
                                  <div>
                                    <button
                                      type="button"
                                      aria-expanded={findingsOpen}
                                      onClick={() =>
                                        setOpenReviewFindingsRound((prev) => ({
                                          ...prev,
                                          [rev.round]: !prev[rev.round],
                                        }))
                                      }
                                      className="inline-flex items-center gap-1 text-[10.5px] font-medium text-slate-600 hover:text-slate-900"
                                    >
                                      {findingsOpen ? (
                                        <ChevronDown className="h-3 w-3" />
                                      ) : (
                                        <ChevronRight className="h-3 w-3" />
                                      )}
                                      <span>
                                        {isZh
                                          ? `展开问题明细 (${findingsCount})`
                                          : `Show findings (${findingsCount})`}
                                      </span>
                                    </button>
                                    {findingsOpen && (
                                      <ul className="mt-1 space-y-1 rounded border border-slate-200 bg-white p-2 text-[10.5px]">
                                        {rev.findings.map((finding, idx) => (
                                          <li
                                            key={`${rev.round}-${idx}-${finding.location}`}
                                            className="flex items-start gap-1.5 text-slate-700"
                                          >
                                            <span
                                              className={`shrink-0 rounded px-1 py-0.2 font-mono text-[9.5px] font-semibold ${
                                                finding.severity === "P0"
                                                  ? "bg-red-100 text-red-800"
                                                  : finding.severity === "P1"
                                                    ? "bg-amber-100 text-amber-800"
                                                    : "bg-slate-100 text-slate-600"
                                              }`}
                                            >
                                              {finding.severity}
                                            </span>
                                            <span className="min-w-0 flex-1 break-words">
                                              <span className="font-medium">{finding.problem}</span>
                                              {finding.location && (
                                                <span className="ml-1 font-mono text-[10px] text-slate-400">
                                                  {finding.location}
                                                </span>
                                              )}
                                              {finding.owner && (
                                                <span className="ml-1 rounded bg-slate-100 px-1 py-0.2 font-mono text-[9.5px] text-slate-500">
                                                  {finding.owner}
                                                </span>
                                              )}
                                            </span>
                                          </li>
                                        ))}
                                      </ul>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : stage?.latestOutputExcerpt ? (
                        <div className="whitespace-pre-wrap break-words rounded-md bg-slate-50 px-2.5 py-2 text-[11.5px] leading-relaxed text-slate-700">
                          {stage.latestOutputExcerpt}
                        </div>
                      ) : (
                        <div className="text-[11px] text-slate-400">
                          {isZh ? "暂无审阅记录。" : "No review rounds yet."}
                        </div>
                      )}
                    </div>
                  )}

                  {stageId === "summary" && (
                    <div className="space-y-1.5">
                      {run.finalReview?.summaryExcerpt || stage?.latestOutputExcerpt ? (
                        <div className="whitespace-pre-wrap break-words rounded-md bg-slate-50 px-2.5 py-2 text-[11.5px] leading-relaxed text-slate-700">
                          {run.finalReview?.summaryExcerpt || stage?.latestOutputExcerpt}
                        </div>
                      ) : (
                        <div className="text-[11px] text-slate-400">
                          {isZh ? "暂无最终总结摘要。" : "No final summary excerpt yet."}
                        </div>
                      )}

                      {botSignoff && (
                        <div
                          data-testid={`stage-bot-signoff-${run.runId}`}
                          className="flex items-start gap-1.5 rounded-md border border-emerald-200/80 bg-emerald-50/70 px-2.5 py-1.5 text-[11px] text-emerald-900"
                        >
                          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
                          <div className="min-w-0 flex-1">
                            <div className="font-medium">
                              {isZh
                                ? `项目 Bot 签核（第 ${botSignoff.round} 轮 · ${formatBeijingTimestamp(botSignoff.decidedAt, true)}）`
                                : `Bot Signoff (Round ${botSignoff.round} · ${formatBeijingTimestamp(botSignoff.decidedAt, true)})`}
                            </div>
                            {botSignoff.summary && (
                              <div className="mt-0.5 whitespace-pre-wrap break-words text-[10.5px] text-emerald-800">
                                {botSignoff.summary}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {run.finalReview?.finalizedAt && (
                        <div className="text-[10.5px] text-slate-500">
                          {isZh ? "总审收口时间：" : "Finalized at: "}
                          <span className="font-mono">
                            {formatBeijingTimestamp(run.finalReview.finalizedAt, true)}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
