import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  GitMerge,
  Layers,
  Loader2,
  Menu,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Square,
  Workflow,
  X,
} from "lucide-react";
import {
  api,
  type VirtualRoom,
  type WorkflowRunState,
  type WorktreeOverviewResponse,
} from "../api";
import { useAppPreferences } from "../preferences";
import { handleFramelessTopbarMouseDown } from "../shell-bridge";
import {
  WORKFLOW_STAGE_ORDER,
  buildRoomsByIdMap,
  computeWorkflowOverviewCounts,
  describeWorkflowCurrentStageAndRound,
  filterWorkflowRuns,
  formatConvergenceFuseProgress,
  formatConvergenceFuseReason,
  formatWorkflowTimeBucketLabel,
  getWorkflowBotSignoff,
  getWorkflowConvergenceFuseInfo,
  groupWorkflowRunsByProject,
  groupWorkflowRunsByTime,
  isWorkflowNeedsHuman,
  isWorkflowRunningOrAutoGate,
  resolveWorkflowDeliveryState,
  resolveWorkflowProjectMeta,
  type WorkflowOverviewGroupBy,
  type WorkflowOverviewStatusFilter,
  type WorkflowProjectMeta,
} from "../utils/workflow-overview-model";
import {
  HOST_VERIFICATION_READY_HINT_EN,
  HOST_VERIFICATION_READY_HINT_ZH,
  STAGE_META,
  deliveryStatusBadge,
  formatBotInterventionBadgeLabel,
  formatBotInterventionTriggerLabel,
  formatDurationMs,
  formatRelativeTimestamp,
  getActiveLiveStagesForRun,
  getBotInterventionQuota,
  getGateInterventionTriggers,
  getGateRootCauseReport,
  getHostVerificationQuota,
  getLatestReviewCounts,
  isRunWaitingBotIntervention,
  isRunWaitingHostVerification,
  runStatusBadge,
  shortCommitHash,
  stageStatusVisual,
  type WorkflowStageLivePatch,
} from "../plugins/workflow-board/workflow-view-helpers";
import { WorkflowRunDetailBody } from "../plugins/workflow-board/WorkflowRunDetailBody";
import { copyWorkflowText, WorkflowDisplayTitle } from "../plugins/workflow-board/WorkflowDisplayTitle";
import {
  WorktreeTopologyWorkspace,
  computeWorktreeSummaryCounts,
} from "../plugins/workflow-board/WorktreeTopologyGraph";
import { formatWorktreeErrorMessage } from "../plugins/workflow-board/WorktreeDiffPreview";

export interface WorkflowOverviewStageProps {
  workflowRuns: WorkflowRunState[];
  liveStageByKey: Record<string, WorkflowStageLivePatch>;
  rooms: VirtualRoom[];
  onRefreshRuns: () => Promise<void>;
  onWorktreesMutated?: (runId: string) => void;
  worktreeRefreshSeq?: number;
  onRoomsUpdated?: (rooms: VirtualRoom[]) => void;
  onNotice?: (message: string) => void;
  onOpenProjectRoom: (projectRoomId: string) => void;
  onOpenStageSubRoom: (subRoomId: string) => void;
  onToggleMobileSidebar?: () => void;
}

interface WorkflowOverviewCardProps {
  run: WorkflowRunState;
  projectMeta: WorkflowProjectMeta;
  showProjectBadge: boolean;
  liveStageByKey: Record<string, WorkflowStageLivePatch>;
  nowMs: number;
  isZh: boolean;
  expanded: boolean;
  focusSection: "gate" | "final_review" | null;
  focusSectionSeq: number;
  onToggleExpand: (runId: string) => void;
  onOpenSection: (runId: string, section: "gate" | "final_review") => void;
  onRefreshRuns: () => Promise<void>;
  onWorktreesMutated?: (runId: string) => void;
  worktreeRefreshSeq?: number;
  onRoomsUpdated?: (rooms: VirtualRoom[]) => void;
  onNotice?: (message: string) => void;
  onOpenProjectRoom: (projectRoomId: string) => void;
  onOpenStageSubRoom: (subRoomId: string) => void;
}

const WorkflowOverviewCard = React.memo(function WorkflowOverviewCard({
  run,
  projectMeta,
  showProjectBadge,
  liveStageByKey,
  nowMs,
  isZh,
  expanded,
  focusSection,
  focusSectionSeq,
  onToggleExpand,
  onOpenSection,
  onRefreshRuns,
  onWorktreesMutated,
  worktreeRefreshSeq = 0,
  onRoomsUpdated,
  onNotice,
  onOpenProjectRoom,
  onOpenStageSubRoom,
}: WorkflowOverviewCardProps) {
  const [busyAction, setBusyAction] = useState<"pause" | "resume" | "stop" | null>(null);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);

  useEffect(() => {
    if (run.status !== "running" && run.status !== "paused" && run.status !== "waiting_gate") {
      setConfirmingStop(false);
    }
  }, [run.status]);

  const needsHuman = isWorkflowNeedsHuman(run);
  const isRunningOrAuto = isWorkflowRunningOrAutoGate(run);
  const waitingHostVerification = isRunWaitingHostVerification(run);
  const waitingBotIntervention = isRunWaitingBotIntervention(run);
  const hostQuota = waitingHostVerification ? getHostVerificationQuota(run) : null;
  const botInterventionQuota = waitingBotIntervention ? getBotInterventionQuota(run) : null;
  const convergenceFuse = getWorkflowConvergenceFuseInfo(run);
  const isFuseTriggered = convergenceFuse.triggered && !needsHuman;
  const botSignoff = getWorkflowBotSignoff(run);
  const botInterventionTriggers = waitingBotIntervention
    ? getGateInterventionTriggers(run.activeGate)
    : [];
  const botInterventionRootCause = waitingBotIntervention
    ? getGateRootCauseReport(run.activeGate)
    : null;
  const statusBadge = runStatusBadge(run.status, run.activeGate);
  const resolvedDelivery = resolveWorkflowDeliveryState(run);
  const deliveryBadge = deliveryStatusBadge(resolvedDelivery, isZh);
  const effectiveDeliveryStatus = resolvedDelivery.effectiveStatus;
  const primaryMergedCommit = resolvedDelivery.delivery?.mergedCommits[0] || null;
  const stageRoundLabel = describeWorkflowCurrentStageAndRound(run, isZh);
  const { latestReview, p0Count, p1Count, p2Count } = getLatestReviewCounts(run);
  const activeLiveStages = getActiveLiveStagesForRun(run, liveStageByKey);
  const primaryLive = activeLiveStages[0] || null;
  const updatedIso = run.updatedAt || run.createdAt;
  const updatedLabel = formatRelativeTimestamp(updatedIso, nowMs, isZh);

  const handlePause = useCallback(async () => {
    setBusyAction("pause");
    setCardError(null);
    setConfirmingStop(false);
    try {
      const res = await api.pauseWorkflowRun(run.runId, "paused_by_user");
      if (!res.ok) {
        setCardError(res.message || (isZh ? "暂停工作流失败" : "Failed to pause workflow"));
      } else {
        onNotice?.(res.message || (isZh ? `已暂停工作流 ${run.runId}` : `Paused ${run.runId}`));
        await onRefreshRuns();
      }
    } catch (err) {
      setCardError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [run.runId, isZh, onNotice, onRefreshRuns]);

  const handleResume = useCallback(async () => {
    setBusyAction("resume");
    setCardError(null);
    setConfirmingStop(false);
    try {
      const res = await api.resumeWorkflowRun(run.runId);
      if (!res.ok) {
        setCardError(res.message || (isZh ? "恢复工作流失败" : "Failed to resume workflow"));
      } else {
        onNotice?.(res.message || (isZh ? `已恢复工作流 ${run.runId}` : `Resumed ${run.runId}`));
        await onRefreshRuns();
      }
    } catch (err) {
      setCardError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [run.runId, isZh, onNotice, onRefreshRuns]);

  const handleStop = useCallback(async () => {
    setBusyAction("stop");
    setCardError(null);
    try {
      const res = await api.stopWorkflowRun(run.runId, "由主人在工作流总览手动停止");
      if (res.rooms) onRoomsUpdated?.(res.rooms);
      if (!res.ok) {
        setCardError(res.message || (isZh ? "停止工作流失败" : "Failed to stop workflow"));
      } else {
        setConfirmingStop(false);
        onNotice?.(res.message || (isZh ? `已停止工作流 ${run.runId}` : `Stopped ${run.runId}`));
        await onRefreshRuns();
      }
    } catch (err) {
      setCardError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [run.runId, isZh, onRoomsUpdated, onNotice, onRefreshRuns]);

  const handleSummaryClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select")) {
      return;
    }
    onToggleExpand(run.runId);
  };

  const accentBorderCls = needsHuman
    ? "border-l-[3px] border-l-rose-500"
    : effectiveDeliveryStatus === "merge_blocked"
      ? "border-l-[3px] border-l-red-500"
      : effectiveDeliveryStatus === "merging"
        ? "border-l-[3px] border-l-sky-500"
        : isRunningOrAuto
          ? "border-l-[3px] border-l-sky-500"
          : effectiveDeliveryStatus === "unmerged" && run.status === "done"
            ? "border-l-[3px] border-l-amber-400"
            : run.status === "paused"
              ? "border-l-[3px] border-l-slate-400"
              : "";

  return (
    <article
      className={`overflow-hidden rounded-xl border border-slate-200/85 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition hover:border-slate-300/90 ${accentBorderCls}`}
    >
      {/* Main Row */}
      <div
        onClick={handleSummaryClick}
        className="cursor-pointer px-4 py-3.5 transition-colors hover:bg-slate-50/50"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          {/* Left & Top Metadata + Semantic Title */}
          <div className="min-w-0 flex-1">
            <WorkflowDisplayTitle
              run={run}
              isZh={isZh}
              size="card"
              expanded={expanded}
              onNotice={onNotice}
              badges={
                <>
                  {showProjectBadge && (
                    projectMeta.archived ? (
                      <span
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10.5px] font-medium text-slate-500"
                        title={isZh ? "项目房已归档，无法直接跳转" : "Project room archived"}
                      >
                        <Archive className="h-3 w-3" />
                        <span className="max-w-[140px] truncate">{projectMeta.projectName}</span>
                        <span className="rounded bg-slate-200/80 px-1 text-[9.5px] text-slate-600">
                          {isZh ? "已归档" : "Archived"}
                        </span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenProjectRoom(projectMeta.projectRoomId);
                        }}
                        title={
                          isZh
                            ? `进入项目母房：${projectMeta.projectName}`
                            : `Open project room: ${projectMeta.projectName}`
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10.5px] font-medium text-slate-700 transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-800"
                      >
                        <FolderOpen className="h-3 w-3 text-slate-400" />
                        <span className="max-w-[160px] truncate">{projectMeta.projectName}</span>
                        <ExternalLink className="h-2.5 w-2.5 text-slate-400" />
                      </button>
                    )
                  )}

                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${statusBadge.className}`}
                  >
                    {statusBadge.label}
                  </span>

                  <span
                    data-testid="workflow-delivery-badge"
                    data-delivery-status={effectiveDeliveryStatus}
                    title={deliveryBadge.title}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${deliveryBadge.className}`}
                  >
                    {deliveryBadge.icon}
                    <span>{deliveryBadge.label}</span>
                  </span>

                  {effectiveDeliveryStatus === "merged" && primaryMergedCommit && (
                    <button
                      type="button"
                      data-testid="overview-copy-commit"
                      onClick={(e) => {
                        e.stopPropagation();
                        void copyWorkflowText(
                          primaryMergedCommit,
                          isZh ? "提交哈希" : "Commit hash",
                          isZh,
                          onNotice,
                        );
                      }}
                      title={
                        isZh
                          ? `复制完整提交哈希：${primaryMergedCommit}`
                          : `Copy full commit hash: ${primaryMergedCommit}`
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50/70 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 transition hover:bg-emerald-100"
                    >
                      <span>{shortCommitHash(primaryMergedCommit)}</span>
                      <Copy className="h-2.5 w-2.5" />
                    </button>
                  )}

                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                      needsHuman
                        ? "bg-rose-100/80 text-rose-800"
                        : isRunningOrAuto
                          ? "bg-sky-100/80 text-sky-800"
                          : "bg-slate-100 text-slate-700"
                    }`}
                  >
                    {stageRoundLabel}
                  </span>

                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                    {run.profileName}
                  </span>

                  {run.finalReview.overlappingFiles.length > 0 && (
                    <span
                      data-testid="overview-overlapping-files-badge"
                      title={run.finalReview.overlappingFiles.join(", ")}
                      className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700"
                    >
                      {isZh
                        ? `重叠文件 ${run.finalReview.overlappingFiles.length}`
                        : `Overlap ${run.finalReview.overlappingFiles.length}`}
                    </span>
                  )}

                  {latestReview && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-mono">
                      <span className="rounded bg-red-50 px-1 py-0.2 text-red-700">P0:{p0Count}</span>
                      <span className="rounded bg-amber-50 px-1 py-0.2 text-amber-800">P1:{p1Count}</span>
                      <span className="rounded bg-slate-100 px-1 py-0.2 text-slate-600">P2:{p2Count}</span>
                    </span>
                  )}

                  <span
                    title={updatedIso || undefined}
                    className="inline-flex items-center gap-1 text-[10.5px] tabular-nums text-slate-400"
                  >
                    <Clock className="h-3 w-3" />
                    {updatedLabel}
                  </span>
                </>
              }
            />
          </div>

          {/* Right Quick Actions (isolated per runId) */}
          <div
            className="flex shrink-0 flex-wrap items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
          >
            {run.status === "waiting_gate" && (
              <button
                type="button"
                onClick={() => onOpenSection(run.runId, "gate")}
                className={`inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11px] font-medium shadow-xs transition ${
                  waitingHostVerification && !needsHuman
                    ? "bg-indigo-600 text-white hover:bg-indigo-700"
                    : waitingBotIntervention && !needsHuman
                      ? "border border-sky-300 bg-sky-50 text-sky-800 hover:bg-sky-100"
                      : "bg-rose-600 text-white hover:bg-rose-700"
                }`}
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                {waitingHostVerification
                  ? isZh
                    ? "提交证据并复审"
                    : "Submit Evidence & Re-review"
                  : waitingBotIntervention
                    ? needsHuman
                      ? isZh
                        ? "查看根因并处理"
                        : "Inspect & Resolve"
                      : isZh
                        ? "随时接管"
                        : "Take Over"
                    : isZh
                      ? "处理关口"
                      : "Resolve Gate"}
              </button>
            )}

            {run.status === "awaiting_final_review" && (
              <button
                type="button"
                onClick={() => onOpenSection(run.runId, "final_review")}
                className="inline-flex h-7 items-center gap-1 rounded-lg bg-amber-600 px-2.5 text-[11px] font-medium text-white shadow-xs transition hover:bg-amber-700"
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                {isZh ? "提交前总审" : "Final Review"}
              </button>
            )}

            {run.status === "done" && effectiveDeliveryStatus === "unmerged" && (
              <button
                type="button"
                onClick={() => onOpenSection(run.runId, "final_review")}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100"
              >
                <GitMerge className="h-3.5 w-3.5" />
                {isZh ? "去合入 / 交付" : "Merge / Deliver"}
              </button>
            )}

            {effectiveDeliveryStatus === "merge_blocked" && (
              <button
                type="button"
                onClick={() => onOpenSection(run.runId, "final_review")}
                className="inline-flex h-7 items-center gap-1 rounded-lg bg-red-600 px-2.5 text-[11px] font-medium text-white shadow-xs transition hover:bg-red-700"
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                {isZh ? "查看受阻并重试" : "Inspect & Retry"}
              </button>
            )}

            {effectiveDeliveryStatus === "merging" && !projectMeta.archived && (
              <button
                type="button"
                onClick={() => onOpenProjectRoom(projectMeta.projectRoomId)}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-sky-300 bg-sky-50 px-2.5 text-[11px] font-medium text-sky-800 transition hover:bg-sky-100"
              >
                <ExternalLink className="h-3 w-3" />
                {isZh ? "查看母房进度" : "Project Room"}
              </button>
            )}

            {run.status === "running" && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handlePause()}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
              >
                {busyAction === "pause" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Pause className="h-3 w-3" />
                )}
                {isZh ? "暂停" : "Pause"}
              </button>
            )}

            {run.status === "paused" && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleResume()}
                className="inline-flex h-7 items-center gap-1 rounded-lg bg-emerald-600 px-2.5 text-[11px] font-medium text-white transition hover:bg-emerald-700 disabled:opacity-50"
              >
                {busyAction === "resume" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                {isZh ? "恢复" : "Resume"}
              </button>
            )}

            {(run.status === "running" || run.status === "paused") &&
              (confirmingStop ? (
                <div className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-300 bg-rose-50 px-1.5">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleStop()}
                    className="inline-flex items-center gap-1 rounded bg-rose-600 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    {busyAction === "stop" && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                    {isZh ? "确认停止" : "Confirm"}
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmingStop(false)}
                    className="rounded px-1.5 py-0.5 text-[10.5px] text-slate-600 hover:bg-white"
                  >
                    {isZh ? "取消" : "Cancel"}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmingStop(true)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 text-[11px] font-medium text-rose-700 transition hover:bg-rose-100 disabled:opacity-50"
                >
                  <Square className="h-3 w-3" />
                  {isZh ? "停止" : "Stop"}
                </button>
              ))}

            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => onToggleExpand(run.runId)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200/90 bg-white px-2 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
            >
              {expanded ? (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  <span>{isZh ? "收起" : "Hide"}</span>
                </>
              ) : (
                <>
                  <ChevronRight className="h-3.5 w-3.5" />
                  <span>{isZh ? "展开" : "Details"}</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Middle Compact 5-Stage Pipeline Pills */}
        <div
          className="mt-3 flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={isZh ? "5 阶段管线进度" : "5-stage pipeline progress"}
        >
          {WORKFLOW_STAGE_ORDER.map((stageId, idx) => {
            const st = run.stages[stageId];
            const meta = STAGE_META[stageId];
            const vis = stageStatusVisual(st.status, st.queueReason, "xs");
            const subRoomId = st.activeSubRoomId;
            const hasSubRoom = Boolean(subRoomId);
            const stageTitle = hasSubRoom
              ? `${meta.label}（${vis.label}）· 点击进入阶段子房`
              : `${meta.label}（${vis.label}）`;

            return (
              <React.Fragment key={stageId}>
                {idx > 0 && (
                  <span className="select-none text-[10px] text-slate-300" aria-hidden="true">
                    →
                  </span>
                )}
                <button
                  type="button"
                  disabled={!hasSubRoom}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (subRoomId) onOpenStageSubRoom(subRoomId);
                  }}
                  title={stageTitle}
                  aria-label={stageTitle}
                  className={`group inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${vis.pillClass} ${
                    hasSubRoom
                      ? "cursor-pointer hover:ring-1 hover:ring-slate-300"
                      : "cursor-default opacity-85"
                  }`}
                >
                  {vis.icon}
                  <span>{meta.shortLabel}</span>
                  <span className="text-[10px] opacity-75">{vis.label}</span>
                  {hasSubRoom && (
                    <ExternalLink className="h-2.5 w-2.5 opacity-45 transition-opacity group-hover:opacity-100" />
                  )}
                </button>
              </React.Fragment>
            );
          })}
        </div>

        {/* Convergence Fuse Neutral Status Strip (no human red-dot, takeover available) */}
        {isFuseTriggered && (
          <div
            data-testid="overview-convergence-fuse-strip"
            className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-300 bg-slate-50/90 px-2.5 py-1.5 text-[11px] text-slate-700"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span className="font-medium text-slate-800">
                {isZh ? "防烧光收口审查中" : "Convergence Fuse Review"}
              </span>
              <span className="truncate text-[10.5px] text-slate-600">
                · {formatConvergenceFuseReason(convergenceFuse.reason, isZh)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 text-[10px]">
              <span className="font-mono text-slate-600">
                {formatConvergenceFuseProgress(convergenceFuse, isZh)}
              </span>
              <span className="text-slate-500">
                {isZh ? "不打扰 · 可随时接管" : "Quiet · Takeover available"}
              </span>
            </div>
          </div>
        )}

        {/* Pinned Bot Signoff Preview on Final Review Card */}
        {run.status === "awaiting_final_review" && botSignoff && (
          <div
            data-testid="overview-bot-signoff-strip"
            className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200/80 bg-emerald-50/60 px-2.5 py-1.5 text-[11px] text-emerald-900"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="shrink-0 font-semibold text-emerald-800">
                {isZh ? "项目 Bot 自主把关审查结论：" : "Bot Signoff:"}
              </span>
              <span className="min-w-0 truncate text-slate-700">{botSignoff.summary}</span>
            </div>
            <span className="shrink-0 font-mono text-[10px] text-emerald-700">
              {isZh ? `第 ${botSignoff.round} 轮` : `R${botSignoff.round}`}
            </span>
          </div>
        )}

        {/* Host Verification Dedicated Hint Strip */}
        {!isFuseTriggered && waitingHostVerification && hostQuota && (
          <div
            className={`mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
              hostQuota.humanTakeover
                ? "border-rose-200/80 bg-rose-50/70 text-rose-800"
                : "border-indigo-200/80 bg-indigo-50/70 text-indigo-800"
            }`}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span className="font-medium">
                {isZh ? HOST_VERIFICATION_READY_HINT_ZH : HOST_VERIFICATION_READY_HINT_EN}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 text-[10.5px]">
              <span className="font-mono">
                {isZh
                  ? `bot 自主复审 ${hostQuota.used}/${hostQuota.max}`
                  : `bot re-review ${hostQuota.used}/${hostQuota.max}`}
              </span>
              {hostQuota.humanTakeover && (
                <span className="rounded bg-rose-600 px-1.5 py-0.2 text-[10px] font-medium text-white">
                  {isZh ? "已由主人接管" : "Human Takeover"}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Bot Intervention Status & Root Cause Strip */}
        {!isFuseTriggered && waitingBotIntervention && botInterventionQuota && (
          <div
            className={`mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
              botInterventionQuota.humanTakeover
                ? "border-rose-200/80 bg-rose-50/70 text-rose-800"
                : "border-sky-200/80 bg-sky-50/70 text-sky-800"
            }`}
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {botInterventionQuota.humanTakeover ? (
                <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-rose-600" />
              ) : (
                <Activity className="h-3.5 w-3.5 shrink-0 animate-pulse text-sky-600" />
              )}
              <span className="min-w-0 truncate font-medium">
                {botInterventionQuota.humanTakeover
                  ? botInterventionRootCause ||
                    run.activeGate?.reason ||
                    formatBotInterventionBadgeLabel(botInterventionQuota, isZh)
                  : formatBotInterventionBadgeLabel(botInterventionQuota, isZh)}
              </span>
              {!botInterventionQuota.humanTakeover && botInterventionTriggers.length > 0 && (
                <span className="hidden truncate text-[10px] text-sky-700 sm:inline">
                  · {botInterventionTriggers.map((tr) => formatBotInterventionTriggerLabel(tr, isZh)).join(" / ")}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5 text-[10.5px]">
              {botInterventionQuota.humanTakeover ? (
                <>
                  <span className="font-mono">
                    {isZh
                      ? `已用 ${botInterventionQuota.used}/${botInterventionQuota.max}`
                      : `used ${botInterventionQuota.used}/${botInterventionQuota.max}`}
                  </span>
                  <span className="rounded bg-rose-600 px-1.5 py-0.2 text-[10px] font-medium text-white">
                    {isZh ? "已升级主人" : "Escalated"}
                  </span>
                </>
              ) : (
                <span className="text-[10px] text-sky-700">
                  {isZh ? "静默处理中 · 可随时接管" : "Quiet · Takeover available"}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Real-time Active Step Strip */}
        {primaryLive && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-sky-200/70 bg-sky-50/70 px-2.5 py-1 text-[11px] text-sky-800">
            <div className="flex min-w-0 items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 shrink-0 animate-pulse text-sky-600" />
              <span className="shrink-0 font-medium">
                {STAGE_META[primaryLive.stageId].label}
              </span>
              <span className="truncate text-sky-700">
                {primaryLive.patch.activeStepTitle ||
                  (primaryLive.patch.status === "waiting_approval"
                    ? isZh
                      ? "等待工具审批…"
                      : "Waiting for tool approval…"
                    : isZh
                      ? "正在执行…"
                      : "Running…")}
              </span>
              {activeLiveStages.length > 1 && (
                <span className="shrink-0 rounded bg-sky-100 px-1.5 py-0.2 text-[10px] font-medium text-sky-700">
                  +{activeLiveStages.length - 1} {isZh ? "并行" : "parallel"}
                </span>
              )}
            </div>
            <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-sky-700">
              {formatDurationMs(Math.max(0, nowMs - primaryLive.patch.startedAt))}
            </span>
          </div>
        )}

        {/* Delivery Status Alert Strip (merge_blocked / merging / legacy unmerged) */}
        {effectiveDeliveryStatus === "unmerged" &&
          run.status === "done" &&
          resolvedDelivery.isDerivedLegacy && (
            <div
              data-testid="overview-delivery-legacy-strip"
              className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-900"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <GitMerge className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
                <span className="min-w-0 truncate">
                  {isZh
                    ? "历史记录缺少交付回执，请人工核对主分支状态后再决定交由 Bot 合入或手工标记。"
                    : "Legacy run has no delivery receipt; verify target branch before merging or marking merged."}
                </span>
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSection(run.runId, "final_review");
                }}
                className="shrink-0 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10.5px] font-medium text-amber-800 hover:bg-amber-50"
              >
                {isZh ? "核对交付" : "Inspect"}
              </button>
            </div>
          )}

        {effectiveDeliveryStatus === "merge_blocked" && (
          <div
            data-testid="overview-delivery-blocked-strip"
            className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50/85 px-2.5 py-1.5 text-[11px] text-red-800"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-600" />
              <span
                className="min-w-0 truncate font-medium"
                title={resolvedDelivery.delivery?.blockedReason || undefined}
              >
                {isZh ? "合入受阻：" : "Merge blocked: "}
                {resolvedDelivery.delivery?.blockedReason ||
                  (isZh ? "请展开查看详情后重试或人工合入" : "Expand details to inspect or retry")}
              </span>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenSection(run.runId, "final_review");
              }}
              className="shrink-0 rounded bg-red-600 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-red-700"
            >
              {isZh ? "处理受阻" : "Resolve"}
            </button>
          </div>
        )}

        {effectiveDeliveryStatus === "merging" && (
          <div
            data-testid="overview-delivery-merging-strip"
            className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50/80 px-2.5 py-1.5 text-[11px] text-sky-900"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-600" />
              <span className="min-w-0 truncate font-medium">
                {isZh
                  ? `项目 Bot 正在执行合入${resolvedDelivery.delivery?.targetBranch ? `（目标分支 ${resolvedDelivery.delivery.targetBranch}）` : ""}，期间锁定重复授权与 worktree 清理`
                  : `Project Bot is merging${resolvedDelivery.delivery?.targetBranch ? ` into ${resolvedDelivery.delivery.targetBranch}` : ""}`}
              </span>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenSection(run.runId, "final_review");
              }}
              className="shrink-0 rounded border border-sky-300 bg-white px-2 py-0.5 text-[10.5px] font-medium text-sky-700 hover:bg-sky-50"
            >
              {isZh ? "查看交付进度" : "Delivery Details"}
            </button>
          </div>
        )}

        {/* Quick Action Error Banner */}
        {cardError && (
          <div
            role="alert"
            onClick={(e) => e.stopPropagation()}
            className="mt-2.5 flex items-start justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11.5px] text-red-700"
          >
            <span className="min-w-0 flex-1 break-words">{cardError}</span>
            <button
              type="button"
              aria-label={isZh ? "关闭错误提示" : "Dismiss error"}
              onClick={() => setCardError(null)}
              className="shrink-0 rounded p-0.5 text-red-500 hover:bg-red-100 hover:text-red-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Expandable Full Detail Section */}
      {expanded && (
        <div className="border-t border-slate-200/80 bg-slate-50/70 px-4 py-3.5">
          <WorkflowRunDetailBody
            run={run}
            liveStageByKey={liveStageByKey}
            showOverviewHeader={false}
            focusSection={focusSection}
            focusSectionSeq={focusSectionSeq}
            worktreeRefreshSeq={worktreeRefreshSeq}
            onOpenProjectRoom={projectMeta.archived ? undefined : onOpenProjectRoom}
            onOpenStageSubRoom={onOpenStageSubRoom}
            onRefreshRuns={onRefreshRuns}
            onWorktreesMutated={onWorktreesMutated}
            onRoomsUpdated={onRoomsUpdated}
            onNotice={onNotice}
          />
        </div>
      )}
    </article>
  );
});

export const WorkflowOverviewStage = React.memo(function WorkflowOverviewStage({
  workflowRuns,
  liveStageByKey,
  rooms,
  onRefreshRuns,
  onWorktreesMutated,
  worktreeRefreshSeq = 0,
  onRoomsUpdated,
  onNotice,
  onOpenProjectRoom,
  onOpenStageSubRoom,
  onToggleMobileSidebar,
}: WorkflowOverviewStageProps) {
  const { t, language } = useAppPreferences();
  const isZh = language !== "en";

  const [activeView, setActiveView] = useState<"list" | "worktrees">("list");
  const [groupBy, setGroupBy] = useState<WorkflowOverviewGroupBy>("project");
  const [statusFilter, setStatusFilter] = useState<WorkflowOverviewStatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [worktreeOverview, setWorktreeOverview] = useState<WorktreeOverviewResponse | null>(null);
  const [worktreeOverviewStale, setWorktreeOverviewStale] = useState(false);
  const [worktreeSnapshotVersion, setWorktreeSnapshotVersion] = useState(0);
  const [listWorktreeRefreshSeq, setListWorktreeRefreshSeq] = useState(0);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const worktreeAbortRef = useRef<AbortController | null>(null);
  const worktreeReqSeqRef = useRef(0);
  const worktreeDataChangeRef = useRef(0);
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const worktreeOverviewRef = useRef(worktreeOverview);
  worktreeOverviewRef.current = worktreeOverview;
  const worktreeLoadingRef = useRef(worktreeLoading);
  worktreeLoadingRef.current = worktreeLoading;
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({});
  const [focusTarget, setFocusTarget] = useState<{
    runId: string;
    section: "gate" | "final_review";
    seq: number;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasLiveRunningStage = useMemo(
    () =>
      workflowRuns.some(
        (run) => run.status === "running" && getActiveLiveStagesForRun(run, liveStageByKey).length > 0,
      ),
    [workflowRuns, liveStageByKey],
  );

  useEffect(() => {
    const intervalMs = hasLiveRunningStage ? 1_000 : 30_000;
    const timer = window.setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [hasLiveRunningStage]);

  const roomsById = useMemo(() => buildRoomsByIdMap(rooms), [rooms]);
  const counts = useMemo(() => computeWorkflowOverviewCounts(workflowRuns), [workflowRuns]);

  const filteredRuns = useMemo(
    () =>
      filterWorkflowRuns(workflowRuns, {
        statusFilter,
        query: searchQuery,
        roomsById,
      }),
    [workflowRuns, statusFilter, searchQuery, roomsById],
  );

  const projectGroups = useMemo(
    () => (groupBy === "project" ? groupWorkflowRunsByProject(filteredRuns, roomsById) : []),
    [groupBy, filteredRuns, roomsById],
  );

  const timeGroups = useMemo(
    () => (groupBy === "time" ? groupWorkflowRunsByTime(filteredRuns, nowMs) : []),
    [groupBy, filteredRuns, nowMs],
  );

  const loadWorktreeOverview = useCallback(async () => {
    worktreeAbortRef.current?.abort();
    const controller = new AbortController();
    worktreeAbortRef.current = controller;
    const seq = ++worktreeReqSeqRef.current;
    const dataVersion = worktreeDataChangeRef.current;
    setWorktreeLoading(true);
    setWorktreeError(null);
    try {
      const res = await api.listWorkflowWorktrees(undefined, {
        signal: controller.signal,
      });
      if (controller.signal.aborted || worktreeReqSeqRef.current !== seq) return;
      setWorktreeOverview(res);
      setWorktreeOverviewStale(dataVersion !== worktreeDataChangeRef.current);
      setWorktreeSnapshotVersion((v) => v + 1);
    } catch (err) {
      if (
        controller.signal.aborted ||
        worktreeReqSeqRef.current !== seq ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        return;
      }
      setWorktreeError(formatWorktreeErrorMessage(err, isZh));
    } finally {
      if (!controller.signal.aborted && worktreeReqSeqRef.current === seq) {
        setWorktreeLoading(false);
      }
    }
  }, [isZh]);

  const invalidateWorktreeOverview = useCallback(() => {
    worktreeDataChangeRef.current += 1;
    setWorktreeOverviewStale(true);
    if (activeViewRef.current === "worktrees") {
      void loadWorktreeOverview();
    }
  }, [loadWorktreeOverview]);

  const runsWorktreeSignature = useMemo(
    () =>
      workflowRuns
        .map((r) =>
          [
            r.runId,
            r.updatedAt,
            r.status,
            r.worktrees.backend?.status ?? "",
            r.worktrees.backend?.path ?? "",
            r.worktrees.frontend?.status ?? "",
            r.worktrees.frontend?.path ?? "",
          ].join(":"),
        )
        .sort()
        .join("|"),
    [workflowRuns],
  );
  const prevRunsWorktreeSigRef = useRef(runsWorktreeSignature);

  useEffect(() => {
    if (prevRunsWorktreeSigRef.current === runsWorktreeSignature) return;
    prevRunsWorktreeSigRef.current = runsWorktreeSignature;
    worktreeDataChangeRef.current += 1;
    setWorktreeOverviewStale(true);
  }, [runsWorktreeSignature]);

  useEffect(() => {
    return () => {
      worktreeAbortRef.current?.abort();
    };
  }, []);

  const handleSelectView = useCallback(
    (nextView: "list" | "worktrees") => {
      setActiveView(nextView);
      if (
        nextView === "worktrees" &&
        (!worktreeOverview || worktreeOverviewStale) &&
        !worktreeLoading
      ) {
        void loadWorktreeOverview();
      }
    },
    [worktreeOverview, worktreeOverviewStale, worktreeLoading, loadWorktreeOverview],
  );

  const worktreeSummaryCounts = useMemo(
    () => (worktreeOverview ? computeWorktreeSummaryCounts(worktreeOverview.projects) : null),
    [worktreeOverview],
  );

  const handleManualRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      if (activeView === "worktrees") {
        setListWorktreeRefreshSeq((v) => v + 1);
        await Promise.all([onRefreshRuns(), loadWorktreeOverview()]);
      } else {
        if (worktreeOverviewRef.current !== null || worktreeLoadingRef.current) {
          invalidateWorktreeOverview();
        }
        setListWorktreeRefreshSeq((v) => v + 1);
        await onRefreshRuns();
      }
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, activeView, onRefreshRuns, loadWorktreeOverview, invalidateWorktreeOverview]);

  const handleToggleExpandRun = useCallback((runId: string) => {
    setExpandedRunIds((prev) => ({ ...prev, [runId]: !prev[runId] }));
  }, []);

  const handleOpenRunSection = useCallback(
    (runId: string, section: "gate" | "final_review") => {
      setExpandedRunIds((prev) => ({ ...prev, [runId]: true }));
      setFocusTarget((prev) => ({
        runId,
        section,
        seq: (prev?.seq ?? 0) + 1,
      }));
    },
    [],
  );

  const handleResetFilters = useCallback(() => {
    setStatusFilter("all");
    setSearchQuery("");
  }, []);

  const hasActiveFilter = statusFilter !== "all" || searchQuery.trim().length > 0;

  const filterPills: Array<{
    id: WorkflowOverviewStatusFilter;
    label: string;
    count: number;
    activeClass: string;
    badgeClass: string;
  }> = [
    {
      id: "all",
      label: t("workflows.filter.all"),
      count: counts.all,
      activeClass: "border-slate-900 bg-slate-900 text-white",
      badgeClass: "bg-slate-100 text-slate-600",
    },
    {
      id: "needs_human",
      label: t("workflows.filter.needsHuman"),
      count: counts.needsHuman,
      activeClass: "border-rose-600 bg-rose-600 text-white",
      badgeClass:
        counts.needsHuman > 0
          ? "bg-rose-100 text-rose-700 font-semibold"
          : "bg-slate-100 text-slate-500",
    },
    {
      id: "unmerged",
      label: t("workflows.filter.unmerged"),
      count: counts.unmerged,
      activeClass: "border-amber-600 bg-amber-600 text-white",
      badgeClass:
        counts.unmerged > 0
          ? "bg-amber-100 text-amber-800 font-semibold"
          : "bg-slate-100 text-slate-500",
    },
    {
      id: "running",
      label: t("workflows.filter.running"),
      count: counts.running,
      activeClass: "border-sky-600 bg-sky-600 text-white",
      badgeClass:
        counts.running > 0
          ? "bg-sky-100 text-sky-700 font-semibold"
          : "bg-slate-100 text-slate-500",
    },
    {
      id: "paused",
      label: t("workflows.filter.paused"),
      count: counts.paused,
      activeClass: "border-slate-700 bg-slate-700 text-white",
      badgeClass: "bg-slate-100 text-slate-600",
    },
    {
      id: "done",
      label: t("workflows.filter.done"),
      count: counts.done,
      activeClass: "border-emerald-600 bg-emerald-600 text-white",
      badgeClass: "bg-emerald-50 text-emerald-700",
    },
    {
      id: "ended",
      label: t("workflows.filter.ended"),
      count: counts.ended,
      activeClass: "border-slate-600 bg-slate-600 text-white",
      badgeClass: "bg-slate-100 text-slate-600",
    },
  ];

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-white">
      {/* Top Bar (aligned with QuotaMonitorStage) */}
      <header
        onMouseDown={handleFramelessTopbarMouseDown}
        className="flex h-13 shrink-0 select-none items-center justify-between gap-2 border-b border-slate-200/70 px-5 max-md:px-3"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {onToggleMobileSidebar && (
            <button
              type="button"
              onClick={onToggleMobileSidebar}
              aria-label={isZh ? "打开导航" : "Open navigation"}
              className="hidden h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 max-md:inline-flex"
            >
              <Menu className="h-[18px] w-[18px]" />
            </button>
          )}
          <div className="inline-flex min-w-0 items-center gap-2">
            <Workflow className="h-4 w-4 shrink-0 text-emerald-600" />
            <h1 className="truncate text-[14px] font-semibold text-slate-900">
              {t("workflows.title")}
            </h1>
          </div>

          {/* Segmented View Switch: Workflow List | Worktree Topology */}
          <div
            role="group"
            aria-label={isZh ? "视图切换" : "View mode"}
            className="inline-flex rounded-lg border border-slate-200/90 bg-slate-100/80 p-0.5"
          >
            <button
              type="button"
              data-testid="overview-tab-list"
              aria-pressed={activeView === "list"}
              onClick={() => handleSelectView("list")}
              className={`inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium transition ${
                activeView === "list"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <span>{t("workflows.view.list")}</span>
              <span className="rounded-full bg-slate-100 px-1.5 text-[9.5px] tabular-nums text-slate-600">
                {counts.all}
              </span>
            </button>
            <button
              type="button"
              data-testid="overview-tab-worktrees"
              aria-pressed={activeView === "worktrees"}
              onClick={() => handleSelectView("worktrees")}
              className={`inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium transition ${
                activeView === "worktrees"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <FolderGit2 className="h-3 w-3 text-sky-600" />
              <span>{t("workflows.view.worktrees")}</span>
              <span
                data-testid="overview-worktrees-badge"
                className="rounded-full bg-slate-100 px-1.5 text-[9.5px] tabular-nums text-slate-600"
              >
                {worktreeSummaryCounts
                  ? `${worktreeSummaryCounts.running}/${worktreeSummaryCounts.mergedCleanable + worktreeSummaryCounts.orphans}`
                  : "--"}
              </span>
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Group By Segmented Control (List View Only) */}
          {activeView === "list" && (
            <div
              role="group"
              aria-label={isZh ? "分组方式" : "Group by"}
              className="inline-flex rounded-lg border border-slate-200/90 bg-slate-100/80 p-0.5"
            >
              <button
                type="button"
                aria-pressed={groupBy === "project"}
                onClick={() => setGroupBy("project")}
                className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition ${
                  groupBy === "project"
                    ? "bg-white text-slate-900 shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <Layers className="h-3 w-3" />
                <span>{t("workflows.groupBy.project")}</span>
              </button>
              <button
                type="button"
                aria-pressed={groupBy === "time"}
                onClick={() => setGroupBy("time")}
                className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition ${
                  groupBy === "time"
                    ? "bg-white text-slate-900 shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <Clock className="h-3 w-3" />
                <span>{t("workflows.groupBy.time")}</span>
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => void handleManualRefresh()}
            disabled={refreshing}
            aria-label={t("workflows.refresh")}
            title={t("workflows.refresh")}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-slate-200/90 bg-white px-2 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            <span className="max-md:hidden">
              {refreshing ? t("workflows.refreshing") : t("workflows.refresh")}
            </span>
          </button>
        </div>
      </header>

      {/* Main Scrollable Content */}
      <div
        className="min-h-0 flex-1 overflow-y-auto bg-slate-50/50 px-6 py-5 max-md:px-4 max-md:py-4"
        aria-busy={refreshing || worktreeLoading}
      >
        <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-4">
          {activeView === "worktrees" ? (
            <WorktreeTopologyWorkspace
              projects={worktreeOverview?.projects ?? []}
              workflowRuns={workflowRuns}
              nowMs={nowMs}
              generatedAt={worktreeOverview?.generatedAt ?? null}
              stale={worktreeOverviewStale}
              snapshotVersion={worktreeSnapshotVersion}
              loading={worktreeLoading}
              error={worktreeError}
              isZh={isZh}
              onRetry={loadWorktreeOverview}
              onAfterMutation={async () => {
                setListWorktreeRefreshSeq((v) => v + 1);
                await Promise.all([loadWorktreeOverview(), onRefreshRuns()]);
              }}
              onOpenStageSubRoom={onOpenStageSubRoom}
              onOpenProjectRoom={onOpenProjectRoom}
              onRoomsUpdated={onRoomsUpdated}
              onNotice={onNotice}
            />
          ) : (
            <>
          {/* Filter Pills + Search Row */}
          <div className="flex flex-col gap-3 rounded-xl border border-slate-200/80 bg-white p-3.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {filterPills.map((pill) => {
                const active = statusFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setStatusFilter(pill.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition ${
                      active
                        ? pill.activeClass
                        : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900"
                    }`}
                  >
                    <span>{pill.label}</span>
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                        active ? "bg-white/20 text-white" : pill.badgeClass
                      }`}
                    >
                      {pill.count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[220px] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  data-testid="overview-workflow-search"
                  placeholder={t("workflows.searchPlaceholder")}
                  aria-label={t("workflows.searchPlaceholder")}
                  className="h-8 w-full rounded-lg border border-slate-200 bg-slate-50/60 pl-8 pr-8 text-[12px] text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-400 focus:bg-white"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label={isZh ? "清空搜索" : "Clear search"}
                    onClick={() => setSearchQuery("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-600"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {hasActiveFilter && (
                <div className="flex items-center gap-2 text-[11.5px] text-slate-500">
                  <span className="tabular-nums">
                    {isZh
                      ? `匹配 ${filteredRuns.length} / ${counts.all} 条`
                      : `${filteredRuns.length} of ${counts.all}`}
                  </span>
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                  >
                    <RotateCcw className="h-3 w-3" />
                    {t("workflows.empty.reset")}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Refresh Error Banner */}
          {refreshError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700"
            >
              <span className="min-w-0 flex-1 break-words">
                {isZh ? `刷新工作流状态失败：${refreshError}` : `Failed to refresh workflows: ${refreshError}`}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleManualRefresh()}
                  className="rounded-md bg-red-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-700"
                >
                  {isZh ? "重试" : "Retry"}
                </button>
                <button
                  type="button"
                  aria-label={isZh ? "关闭提示" : "Dismiss"}
                  onClick={() => setRefreshError(null)}
                  className="rounded p-0.5 text-red-500 hover:bg-red-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Empty States */}
          {workflowRuns.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-12 text-center">
              <Workflow className="mx-auto h-9 w-9 text-slate-300" />
              <div className="mt-3 text-[13.5px] font-semibold text-slate-700">
                {t("workflows.empty.noneTitle")}
              </div>
              <div className="mx-auto mt-1.5 max-w-md text-[12px] text-slate-400">
                {t("workflows.empty.noneDesc")}
              </div>
            </div>
          ) : filteredRuns.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-10 text-center">
              <Search className="mx-auto h-8 w-8 text-slate-300" />
              <div className="mt-3 text-[13.5px] font-semibold text-slate-700">
                {t("workflows.empty.filteredTitle")}
              </div>
              <div className="mt-1 text-[12px] text-slate-400">
                {t("workflows.empty.filteredDesc")}
              </div>
              <button
                type="button"
                onClick={handleResetFilters}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("workflows.empty.reset")}
              </button>
            </div>
          ) : groupBy === "project" ? (
            /* Group By Project (Default) */
            <div className="space-y-4">
              {projectGroups.map((group) => {
                const isCollapsed = Boolean(collapsedProjects[group.projectRoomId]);
                return (
                  <section
                    key={group.projectRoomId}
                    aria-label={group.projectName}
                    className="space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-white px-3.5 py-2.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <button
                          type="button"
                          aria-expanded={!isCollapsed}
                          aria-label={
                            isCollapsed
                              ? isZh
                                ? `展开项目 ${group.projectName}`
                                : `Expand ${group.projectName}`
                              : isZh
                                ? `折叠项目 ${group.projectName}`
                                : `Collapse ${group.projectName}`
                          }
                          onClick={() =>
                            setCollapsedProjects((prev) => ({
                              ...prev,
                              [group.projectRoomId]: !prev[group.projectRoomId],
                            }))
                          }
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                        >
                          {isCollapsed ? (
                            <ChevronRight className="h-4 w-4" />
                          ) : (
                            <ChevronDown className="h-4 w-4" />
                          )}
                        </button>

                        {group.archived ? (
                          <div className="flex min-w-0 items-center gap-1.5">
                            <Archive className="h-4 w-4 shrink-0 text-slate-400" />
                            <span className="truncate text-[13px] font-semibold text-slate-600">
                              {group.projectName}
                            </span>
                            <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">
                              {t("workflows.archived")}
                            </span>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onOpenProjectRoom(group.projectRoomId)}
                            title={
                              isZh
                                ? `一键进入项目母房：${group.projectName}`
                                : `Open project room: ${group.projectName}`
                            }
                            className="group flex min-w-0 items-center gap-1.5 text-left"
                          >
                            <FolderOpen className="h-4 w-4 shrink-0 text-emerald-600" />
                            <span className="truncate text-[13px] font-semibold text-slate-900 group-hover:text-emerald-700">
                              {group.projectName}
                            </span>
                            <ExternalLink className="h-3 w-3 shrink-0 text-slate-400 opacity-60 transition group-hover:text-emerald-600 group-hover:opacity-100" />
                          </button>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-[11px]">
                        {group.needsHumanCount > 0 && (
                          <span className="rounded-full bg-rose-50 px-2 py-0.5 font-medium text-rose-700 ring-1 ring-rose-200/80">
                            {isZh
                              ? `待人工 ${group.needsHumanCount}`
                              : `${group.needsHumanCount} action`}
                          </span>
                        )}
                        {group.runningCount > 0 && (
                          <span className="rounded-full bg-sky-50 px-2 py-0.5 font-medium text-sky-700 ring-1 ring-sky-200/80">
                            {isZh
                              ? `运行中 ${group.runningCount}`
                              : `${group.runningCount} running`}
                          </span>
                        )}
                        {group.pausedCount > 0 && (
                          <span className="rounded-full bg-slate-100 px-2 py-0.5 font-medium text-slate-600">
                            {isZh
                              ? `已暂停 ${group.pausedCount}`
                              : `${group.pausedCount} paused`}
                          </span>
                        )}
                        <span className="tabular-nums text-slate-400">
                          {isZh ? `共 ${group.totalCount} 条` : `${group.totalCount} total`}
                        </span>
                      </div>
                    </div>

                    {!isCollapsed && (
                      <div className="space-y-2.5 pl-2 max-md:pl-0">
                        {group.runs.map((run) => (
                          <WorkflowOverviewCard
                            key={run.runId}
                            run={run}
                            projectMeta={{
                              projectRoomId: group.projectRoomId,
                              projectName: group.projectName,
                              projectSlug: group.projectSlug,
                              archived: group.archived,
                            }}
                            showProjectBadge={false}
                            liveStageByKey={liveStageByKey}
                            nowMs={nowMs}
                            isZh={isZh}
                            expanded={Boolean(expandedRunIds[run.runId])}
                            focusSection={
                              focusTarget?.runId === run.runId ? focusTarget.section : null
                            }
                            focusSectionSeq={
                              focusTarget?.runId === run.runId ? focusTarget.seq : 0
                            }
                            onToggleExpand={handleToggleExpandRun}
                            onOpenSection={handleOpenRunSection}
                            onRefreshRuns={onRefreshRuns}
                            onWorktreesMutated={invalidateWorktreeOverview}
                            worktreeRefreshSeq={listWorktreeRefreshSeq}
                            onRoomsUpdated={onRoomsUpdated}
                            onNotice={onNotice}
                            onOpenProjectRoom={onOpenProjectRoom}
                            onOpenStageSubRoom={onOpenStageSubRoom}
                          />
                        ))}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          ) : (
            /* Group By Time (Today / Yesterday / Last 7 Days / Older; hide empty buckets) */
            <div className="space-y-5">
              {timeGroups.map((bucketGroup) => {
                const label = formatWorkflowTimeBucketLabel(bucketGroup.bucket, isZh);
                return (
                  <section
                    key={bucketGroup.bucket}
                    aria-label={label}
                    className="space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2 px-1">
                      <div className="flex items-center gap-2">
                        <h2 className="text-[12.5px] font-semibold text-slate-700">{label}</h2>
                        <span className="rounded-full bg-slate-200/70 px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-slate-600">
                          {bucketGroup.runs.length}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 text-[10.5px]">
                        {bucketGroup.needsHumanCount > 0 && (
                          <span className="rounded-full bg-rose-50 px-2 py-0.5 font-medium text-rose-700">
                            {isZh
                              ? `待人工 ${bucketGroup.needsHumanCount}`
                              : `${bucketGroup.needsHumanCount} action`}
                          </span>
                        )}
                        {bucketGroup.runningCount > 0 && (
                          <span className="rounded-full bg-sky-50 px-2 py-0.5 font-medium text-sky-700">
                            {isZh
                              ? `运行中 ${bucketGroup.runningCount}`
                              : `${bucketGroup.runningCount} running`}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2.5">
                      {bucketGroup.runs.map((run) => (
                        <WorkflowOverviewCard
                          key={run.runId}
                          run={run}
                          projectMeta={resolveWorkflowProjectMeta(run, roomsById)}
                          showProjectBadge
                          liveStageByKey={liveStageByKey}
                          nowMs={nowMs}
                          isZh={isZh}
                          expanded={Boolean(expandedRunIds[run.runId])}
                          focusSection={
                            focusTarget?.runId === run.runId ? focusTarget.section : null
                          }
                          focusSectionSeq={
                            focusTarget?.runId === run.runId ? focusTarget.seq : 0
                          }
                          onToggleExpand={handleToggleExpandRun}
                          onOpenSection={handleOpenRunSection}
                          onRefreshRuns={onRefreshRuns}
                          onWorktreesMutated={invalidateWorktreeOverview}
                          worktreeRefreshSeq={listWorktreeRefreshSeq}
                          onRoomsUpdated={onRoomsUpdated}
                          onNotice={onNotice}
                          onOpenProjectRoom={onOpenProjectRoom}
                          onOpenStageSubRoom={onOpenStageSubRoom}
                        />
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
            </>
          )}
        </div>
      </div>
    </div>
  );
});
