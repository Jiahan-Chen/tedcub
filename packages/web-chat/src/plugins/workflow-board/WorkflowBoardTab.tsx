import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FolderGit2,
  Loader2,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Square,
  Trash2,
  Workflow,
  XCircle,
} from "lucide-react";
import {
  api,
  isWorkflowSubRoom,
  type VirtualRoom,
  type WorkflowGateChoice,
  type WorkflowModelCandidate,
  type WorkflowProfilesFile,
  type WorkflowRunState,
  type WorkflowStageId,
  type WorkflowStageRuntimeState,
} from "../../api";

export interface WorkflowStageLivePatch {
  runId: string;
  stage: WorkflowStageId;
  subRoomId: string;
  status: "running" | "waiting_approval";
  liveText?: string;
  activeStepTitle?: string;
  startedAt: number;
}

const ACTIVE_STATUSES = new Set(["running", "waiting_gate", "awaiting_final_review", "paused"]);

const STAGE_META: Record<
  WorkflowStageId,
  { label: string; shortDesc: string }
> = {
  research: { label: "前期调研", shortDesc: "只读摸排与接口契约" },
  backend: { label: "后端开发", shortDesc: "独立 worktree 编码与单测" },
  frontend: { label: "前端开发", shortDesc: "独立 worktree 编码与构建" },
  review: { label: "独立审阅", shortDesc: "只读核查与结构化返修" },
  summary: { label: "提交前总结", shortDesc: "重叠扫描与总审报告" },
};

function runPriority(run: WorkflowRunState): number {
  if (run.status === "waiting_gate" && run.activeGate?.humanOnly) return 0;
  if (run.status === "awaiting_final_review") return 1;
  if (run.status === "waiting_gate") return 2;
  if (run.status === "running") return 3;
  if (run.status === "paused") return 4;
  return 5;
}

function formatDurationMs(ms?: number): string {
  if (!ms || ms < 0) return "--";
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m${rem}s`;
}

function runStatusBadge(status: WorkflowRunState["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "running":
      return { label: "执行中", className: "bg-sky-50 text-sky-700 border-sky-200" };
    case "waiting_gate":
      return { label: "待关口决策", className: "bg-rose-50 text-rose-700 border-rose-200" };
    case "awaiting_final_review":
      return { label: "待提交前总审", className: "bg-amber-50 text-amber-800 border-amber-200" };
    case "paused":
      return { label: "已暂停", className: "bg-slate-100 text-slate-700 border-slate-200" };
    case "done":
      return { label: "已完成", className: "bg-emerald-50 text-emerald-700 border-emerald-200" };
    case "stopped":
      return { label: "已停止", className: "bg-slate-100 text-slate-600 border-slate-200" };
    case "failed":
      return { label: "失败", className: "bg-red-50 text-red-700 border-red-200" };
    default:
      return { label: status, className: "bg-slate-50 text-slate-600 border-slate-200" };
  }
}

function stageStatusVisual(
  status: WorkflowStageRuntimeState["status"],
  queueReason?: string | null,
): {
  label: string;
  badgeClass: string;
  icon: React.ReactNode;
} {
  if (status === "running" && queueReason) {
    return {
      label: "并发排队中",
      badgeClass: "bg-amber-50 text-amber-700 border-amber-200",
      icon: <Clock className="h-3.5 w-3.5 text-amber-600" />,
    };
  }
  switch (status) {
    case "running":
      return {
        label: "运行中",
        badgeClass: "bg-sky-50 text-sky-700 border-sky-200",
        icon: <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />,
      };
    case "awaiting_repair":
      return {
        label: "待返修",
        badgeClass: "bg-amber-50 text-amber-700 border-amber-200",
        icon: <Clock className="h-3.5 w-3.5 text-amber-600" />,
      };
    case "done":
      return {
        label: "已完成",
        badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
        icon: <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />,
      };
    case "failed":
      return {
        label: "失败",
        badgeClass: "bg-red-50 text-red-700 border-red-200",
        icon: <XCircle className="h-3.5 w-3.5 text-red-600" />,
      };
    case "skipped":
      return {
        label: "已跳过",
        badgeClass: "bg-slate-50 text-slate-500 border-slate-200",
        icon: <PauseCircle className="h-3.5 w-3.5 text-slate-400" />,
      };
    default:
      return {
        label: "待启动",
        badgeClass: "bg-slate-50 text-slate-500 border-slate-200",
        icon: <Clock className="h-3.5 w-3.5 text-slate-400" />,
      };
  }
}

export const WorkflowBoardTab: React.FC<{
  activeRoom: VirtualRoom | null;
  allRooms: VirtualRoom[];
  workflowRuns: WorkflowRunState[];
  liveStageByKey: Record<string, WorkflowStageLivePatch>;
  onOpenStageSubRoom: (subRoomId: string) => void;
  onRefreshRuns: () => Promise<void>;
  onRoomsUpdated?: (rooms: VirtualRoom[]) => void;
  onNotice?: (message: string) => void;
}> = ({
  activeRoom,
  allRooms,
  workflowRuns,
  liveStageByKey,
  onOpenStageSubRoom,
  onRefreshRuns,
  onRoomsUpdated,
  onNotice,
}) => {
  // Resolve the project mother room even if currently viewing a workflow stage sub-room
  const projectRoom = useMemo(() => {
    if (!activeRoom) return null;
    if (isWorkflowSubRoom(activeRoom) && activeRoom.parentGroupId) {
      return allRooms.find((r) => r.id === activeRoom.parentGroupId) || activeRoom;
    }
    return activeRoom;
  }, [activeRoom, allRooms]);

  const projectRuns = useMemo(() => {
    if (!projectRoom) return [];
    return workflowRuns
      .filter((r) => r.projectRoomId === projectRoom.id)
      .sort((a, b) => {
        const pa = runPriority(a);
        const pb = runPriority(b);
        if (pa !== pb) return pa - pb;
        return (b.updatedAt || "").localeCompare(a.updatedAt || "");
      });
  }, [workflowRuns, projectRoom]);

  const activeRuns = useMemo(
    () => projectRuns.filter((r) => ACTIVE_STATUSES.has(r.status)),
    [projectRuns],
  );
  const historyRuns = useMemo(
    () => projectRuns.filter((r) => !ACTIVE_STATUSES.has(r.status)),
    [projectRuns],
  );

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [profilesFile, setProfilesFile] = useState<WorkflowProfilesFile | null>(null);
  const [showStartForm, setShowStartForm] = useState(false);
  const [starting, setStarting] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Start form state
  const [formProjectRoot, setFormProjectRoot] = useState("");
  const [formTask, setFormTask] = useState("");
  const [formConstraints, setFormConstraints] = useState("");
  const [formProfile, setFormProfile] = useState("default");
  const [formUseWorktree, setFormUseWorktree] = useState(true);
  const [formGateMode, setFormGateMode] = useState<"bot-auto" | "human">("bot-auto");
  const [formMaxRounds, setFormMaxRounds] = useState(5);
  const [formSkipBackend, setFormSkipBackend] = useState(false);
  const [formSkipFrontend, setFormSkipFrontend] = useState(false);

  // Gate & finalize inline prompt states
  const [pendingGateChoice, setPendingGateChoice] = useState<WorkflowGateChoice | null>(null);
  const [gateReason, setGateReason] = useState("");
  const [showRequestChanges, setShowRequestChanges] = useState(false);
  const [requestChangesText, setRequestChangesText] = useState("");
  const [cleanupConfirmWarnings, setCleanupConfirmWarnings] = useState<string[] | null>(null);
  const [expandedStageAttempts, setExpandedStageAttempts] = useState<Record<string, boolean>>({});
  const [showReviewHistory, setShowReviewHistory] = useState(false);

  // Load profiles once
  useEffect(() => {
    api
      .getWorkflowProfiles()
      .then((res) => {
        if (res.profiles) {
          setProfilesFile(res.profiles);
          setFormProfile(res.profiles.active || "default");
        }
      })
      .catch(() => {});
  }, []);

  // Pre-fill project root from room folder assets
  useEffect(() => {
    if (!projectRoom) return;
    const folderAsset = projectRoom.assets?.find((a) => a.kind === "folder" && a.location);
    if (folderAsset?.location) {
      setFormProjectRoot(folderAsset.location);
    }
  }, [projectRoom?.id]);

  // Keep selectedRunId synchronized with current room's runs
  useEffect(() => {
    if (activeRoom && isWorkflowSubRoom(activeRoom) && activeRoom.workflowMeta?.runId) {
      setSelectedRunId(activeRoom.workflowMeta.runId);
      return;
    }
    if (selectedRunId && projectRuns.some((r) => r.runId === selectedRunId)) {
      return;
    }
    const next = activeRuns[0] || historyRuns[0] || null;
    setSelectedRunId(next ? next.runId : null);
  }, [activeRoom?.id, projectRuns, activeRuns, historyRuns, selectedRunId]);

  const selectedRun = useMemo(
    () => projectRuns.find((r) => r.runId === selectedRunId) || projectRuns[0] || null,
    [projectRuns, selectedRunId],
  );

  // Reset per-run transient state when switching runs
  useEffect(() => {
    setPendingGateChoice(null);
    setGateReason("");
    setShowRequestChanges(false);
    setRequestChangesText("");
    setCleanupConfirmWarnings(null);
    setActionError(null);
  }, [selectedRun?.runId]);

  const copyText = useCallback(
    (text: string, label: string) => {
      navigator.clipboard?.writeText(text).catch(() => {});
      onNotice?.(`已复制${label}：${text}`);
    },
    [onNotice],
  );

  const handleStartRun = useCallback(async () => {
    if (!projectRoom) return;
    const root = formProjectRoot.trim();
    const task = formTask.trim();
    if (!root || !task) {
      setActionError("请填写项目物理路径和研发任务描述。");
      return;
    }
    setStarting(true);
    setActionError(null);
    try {
      const res = await api.startWorkflowRun({
        projectRoomId: projectRoom.id,
        projectRoot: root,
        task,
        constraints: formConstraints.trim() || undefined,
        profile: formProfile,
        useWorktree: formUseWorktree,
        gateMode: formGateMode,
        maxRounds: formMaxRounds,
        skipBackend: formSkipBackend,
        skipFrontend: formSkipFrontend,
      });
      if (res.rooms) onRoomsUpdated?.(res.rooms);
      setSelectedRunId(res.run.runId);
      setShowStartForm(false);
      setFormTask("");
      setFormConstraints("");
      onNotice?.(`已启动工作流 ${res.run.runId}`);
      await onRefreshRuns();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  }, [
    projectRoom,
    formProjectRoot,
    formTask,
    formConstraints,
    formProfile,
    formUseWorktree,
    formGateMode,
    formMaxRounds,
    formSkipBackend,
    formSkipFrontend,
    onRoomsUpdated,
    onNotice,
    onRefreshRuns,
  ]);

  const handleGateSubmit = useCallback(
    async (choice: WorkflowGateChoice, reason?: string, switchModel?: WorkflowModelCandidate) => {
      if (!selectedRun?.activeGate) return;
      if (
        (choice === "instruct-backend" ||
          choice === "instruct-frontend" ||
          choice === "instruct-contract") &&
        !(reason || "").trim()
      ) {
        setPendingGateChoice(choice);
        return;
      }
      setBusyAction(`gate:${choice}`);
      setActionError(null);
      try {
        const res = await api.answerWorkflowGate(selectedRun.runId, {
          gateId: selectedRun.activeGate.gateId,
          choice,
          decidedBy: "human",
          reason: (reason || "").trim() || undefined,
          ...(switchModel ? { switchModel } : {}),
        });
        if (!res.ok) {
          setActionError(res.message || "关口提交失败");
        } else {
          setPendingGateChoice(null);
          setGateReason("");
          onNotice?.(res.message);
          await onRefreshRuns();
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    },
    [selectedRun, onNotice, onRefreshRuns],
  );

  const handleStopRun = useCallback(async () => {
    if (!selectedRun) return;
    setBusyAction("stop");
    setActionError(null);
    try {
      const res = await api.stopWorkflowRun(selectedRun.runId, "由主人在工作流面板手动停止");
      if (res.rooms) onRoomsUpdated?.(res.rooms);
      onNotice?.(res.message);
      await onRefreshRuns();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [selectedRun, onRoomsUpdated, onNotice, onRefreshRuns]);

  const handleResumeRun = useCallback(async () => {
    if (!selectedRun) return;
    setBusyAction("resume");
    setActionError(null);
    try {
      const res = await api.resumeWorkflowRun(selectedRun.runId);
      onNotice?.(res.message);
      await onRefreshRuns();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [selectedRun, onNotice, onRefreshRuns]);

  const handleFinalize = useCallback(
    async (
      action: "mark_done" | "request_changes" | "cleanup_worktrees",
      opts?: { instruction?: string; force?: boolean },
    ) => {
      if (!selectedRun) return;
      setBusyAction(`finalize:${action}`);
      setActionError(null);
      try {
        const res = await api.finalizeWorkflowRun(selectedRun.runId, {
          action,
          instruction: opts?.instruction,
          force: opts?.force,
        });
        if (res.rooms) onRoomsUpdated?.(res.rooms);
        if (res.requiresConfirmation) {
          setCleanupConfirmWarnings(res.warnings || [res.message]);
        } else if (!res.ok) {
          setActionError(res.message || "操作失败");
        } else {
          setCleanupConfirmWarnings(null);
          setShowRequestChanges(false);
          setRequestChangesText("");
          onNotice?.(res.message);
          await onRefreshRuns();
        }
      } catch (err) {
        // jsonFetch throws on non-2xx; check if server returned requiresConfirmation payload
        const msg = err instanceof Error ? err.message : String(err);
        if (action === "cleanup_worktrees" && !opts?.force && msg.includes("未提交/未合并")) {
          setCleanupConfirmWarnings([msg]);
        } else {
          setActionError(msg);
        }
      } finally {
        setBusyAction(null);
      }
    },
    [selectedRun, onRoomsUpdated, onNotice, onRefreshRuns],
  );

  if (!projectRoom) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-slate-400">
        请先选择一个项目房间查看工作流。
      </div>
    );
  }

  const latestReview = selectedRun?.reviews[selectedRun.reviews.length - 1] || null;
  const p0Count = latestReview
    ? latestReview.findings.filter((f) => f.severity === "P0").length
    : 0;
  const p1Count = latestReview
    ? latestReview.findings.filter((f) => f.severity === "P1").length
    : 0;
  const p2Count = latestReview
    ? latestReview.findings.filter((f) => f.severity === "P2").length
    : 0;

  const renderStageCard = (stageId: WorkflowStageId) => {
    if (!selectedRun) return null;
    const st = selectedRun.stages[stageId];
    const meta = STAGE_META[stageId];
    const vis = stageStatusVisual(st.status, st.queueReason);
    const live = liveStageByKey[`${selectedRun.runId}:${stageId}`];
    const subRoomId = st.activeSubRoomId;
    const hasSubRoom = Boolean(subRoomId);
    const isViewingThisStage = Boolean(activeRoom && subRoomId && activeRoom.id === subRoomId);
    const attemptsExpanded = Boolean(expandedStageAttempts[stageId]);
    const latestAttempt = st.attempts[st.attempts.length - 1] || null;
    const attemptDurationMs =
      latestAttempt && latestAttempt.startedAt && latestAttempt.completedAt
        ? Math.max(0, Date.parse(latestAttempt.completedAt) - Date.parse(latestAttempt.startedAt))
        : undefined;
    const activeModelLabel = latestAttempt
      ? `${latestAttempt.mode}/${latestAttempt.model || "default"}${latestAttempt.effort ? ` (${latestAttempt.effort})` : ""}`
      : null;
    const stageSkills = selectedRun.resolvedSkills?.[stageId];
    const reqSkills = stageSkills?.required || [];
    const availSkills = stageSkills?.available || [];

    return (
      <div
        key={stageId}
        className={`rounded-xl border p-3 transition-colors ${
          isViewingThisStage
            ? "border-emerald-400 bg-emerald-50/40"
            : "border-slate-200 bg-white hover:border-slate-300"
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            disabled={!hasSubRoom}
            onClick={() => subRoomId && onOpenStageSubRoom(subRoomId)}
            className={`group flex flex-1 items-start gap-2 text-left ${
              hasSubRoom ? "cursor-pointer" : "cursor-default"
            }`}
          >
            <div className="mt-0.5 shrink-0">{vis.icon}</div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-[13px] font-semibold text-slate-800">{meta.label}</span>
                <span className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${vis.badgeClass}`}>
                  {vis.label}
                </span>
                {hasSubRoom && (
                  <ExternalLink className="h-3 w-3 text-slate-400 opacity-0 transition-opacity group-hover:opacity-100" />
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">{meta.shortDesc}</div>
            </div>
          </button>
          <span className="shrink-0 text-[10px] text-slate-400">
            {formatDurationMs(attemptDurationMs)}
          </span>
        </div>

        {(activeModelLabel || st.queueReason || live?.activeStepTitle || reqSkills.length > 0 || availSkills.length > 0) && (
          <div className="mt-2 space-y-1 text-[11px]">
            {activeModelLabel && (
              <div className="truncate font-mono text-[10px] text-slate-500">
                模型：{activeModelLabel}
              </div>
            )}
            {(reqSkills.length > 0 || availSkills.length > 0) && (
              <div className="flex flex-wrap items-center gap-1 text-[10px]">
                {reqSkills.map((sk) => (
                  <span
                    key={`req-${sk.name}`}
                    className="rounded bg-indigo-50 px-1.5 py-0.5 font-mono text-indigo-700"
                    title={`必读技能：${sk.path}`}
                  >
                    必读:{sk.name}
                  </span>
                ))}
                {availSkills.map((sk) => (
                  <span
                    key={`avail-${sk.name}`}
                    className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-600"
                    title={`可选技能：${sk.path}`}
                  >
                    可选:{sk.name}
                  </span>
                ))}
              </div>
            )}
            {st.queueReason && (
              <div className="rounded-md bg-amber-50 px-2 py-1 text-[10px] text-amber-800">
                {st.queueReason}
              </div>
            )}
            {st.status === "running" && !st.queueReason && live?.activeStepTitle && (
              <div className="truncate rounded-md bg-sky-50 px-2 py-1 text-[10px] text-sky-700">
                {live.activeStepTitle}
              </div>
            )}
          </div>
        )}

        {latestAttempt?.error && st.status === "failed" && (
          <div className="mt-2 rounded-md bg-red-50 px-2 py-1 text-[10px] text-red-700">
            {latestAttempt.error}
          </div>
        )}

        {st.attempts.length > 1 && (
          <div className="mt-2 border-t border-slate-100 pt-1.5">
            <button
              type="button"
              onClick={() =>
                setExpandedStageAttempts((prev) => ({ ...prev, [stageId]: !prev[stageId] }))
              }
              className="flex items-center gap-1 text-[10px] font-medium text-slate-500 hover:text-slate-700"
            >
              {attemptsExpanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              共 {st.attempts.length} 次尝试（含接替子房）
            </button>
            {attemptsExpanded && (
              <div className="mt-1 space-y-1">
                {st.attempts.map((att) => (
                  <button
                    key={`${stageId}-att-${att.attempt}`}
                    type="button"
                    onClick={() => onOpenStageSubRoom(att.subRoomId)}
                    className="flex w-full items-center justify-between rounded bg-slate-50 px-2 py-1 text-left text-[10px] text-slate-600 hover:bg-slate-100"
                  >
                    <span className="truncate">
                      #{att.attempt} · {att.mode}/{att.model || "default"} ({att.outcome})
                    </span>
                    <ExternalLink className="h-2.5 w-2.5 shrink-0 text-slate-400" />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-slate-50/60">
      {/* Top Bar: Multi-Run Switcher + History Dropdown + Launch Button */}
      <div className="shrink-0 border-b border-slate-200 bg-white px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Workflow className="h-4 w-4 shrink-0 text-emerald-600" />
            <span className="truncate text-xs font-semibold text-slate-800">
              {projectRoom.name} · 研发工作流
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => void onRefreshRuns()}
              title="刷新工作流状态"
              className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowStartForm((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
            >
              <Plus className="h-3 w-3" />
              新草案
            </button>
          </div>
        </div>

        {/* Multi-run switcher strip + history selector */}
        {(activeRuns.length > 0 || historyRuns.length > 0) && (
          <div className="mt-2 flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {activeRuns.map((run) => {
              const isSelected = selectedRun?.runId === run.runId;
              const needsHuman =
                (run.status === "waiting_gate" && run.activeGate?.humanOnly) ||
                run.status === "awaiting_final_review";
              return (
                <button
                  key={run.runId}
                  type="button"
                  onClick={() => setSelectedRunId(run.runId)}
                  className={`flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                    isSelected
                      ? "border-emerald-500 bg-emerald-50 text-emerald-900 font-medium"
                      : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      needsHuman
                        ? "bg-rose-500 animate-pulse"
                        : run.status === "running"
                          ? "bg-sky-500 animate-pulse"
                          : "bg-amber-400"
                    }`}
                  />
                  <span className="font-mono text-[10px]">#{run.runId.slice(-4)}</span>
                  <span className="max-w-[110px] truncate">{run.task}</span>
                </button>
              );
            })}
            {historyRuns.length > 0 && (
              <select
                aria-label="历史工作流记录"
                value={
                  selectedRun && !ACTIVE_STATUSES.has(selectedRun.status)
                    ? selectedRun.runId
                    : ""
                }
                onChange={(e) => {
                  if (e.target.value) setSelectedRunId(e.target.value);
                }}
                className="ml-auto shrink-0 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 outline-none focus:border-emerald-400"
              >
                <option value="">历史记录 ({historyRuns.length})</option>
                {historyRuns.map((r) => (
                  <option key={r.runId} value={r.runId}>
                    [{runStatusBadge(r.status).label}] #{r.runId.slice(-4)} {r.task.slice(0, 22)}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {actionError && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {actionError}
          </div>
        )}

        {/* Quick Start Form */}
        {showStartForm && (
          <div className="rounded-xl border border-emerald-200 bg-white p-3 shadow-xs space-y-2.5">
            <div className="text-xs font-semibold text-slate-800">启动新草案工作流</div>
            <div className="space-y-1.5">
              <label className="block text-[11px] text-slate-600">项目物理路径</label>
              <input
                type="text"
                value={formProjectRoot}
                onChange={(e) => setFormProjectRoot(e.target.value)}
                placeholder="/home/martin/tedcub"
                className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-emerald-400"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-[11px] text-slate-600">研发任务描述</label>
              <textarea
                rows={3}
                value={formTask}
                onChange={(e) => setFormTask(e.target.value)}
                placeholder="写明本次草案目标、改动范围与验收要点..."
                className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs outline-none focus:border-emerald-400"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-slate-600">模板 Profile</label>
                <select
                  value={formProfile}
                  onChange={(e) => setFormProfile(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs"
                >
                  {Object.keys(profilesFile?.profiles || { default: true, "local-only": true, "magpie-only": true }).map(
                    (name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ),
                  )}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-600">关口模式</label>
                <select
                  value={formGateMode}
                  onChange={(e) => setFormGateMode(e.target.value as "bot-auto" | "human")}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs"
                >
                  <option value="bot-auto">bot-auto（常规自主）</option>
                  <option value="human">human（仅主人拍板）</option>
                </select>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={formUseWorktree}
                  onChange={(e) => setFormUseWorktree(e.target.checked)}
                />
                独立 git worktree
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={formSkipBackend}
                  onChange={(e) => setFormSkipBackend(e.target.checked)}
                />
                跳过后端
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={formSkipFrontend}
                  onChange={(e) => setFormSkipFrontend(e.target.checked)}
                />
                跳过前端
              </label>
              <label className="flex items-center gap-1">
                返修上限
                <input
                  type="number"
                  min={0}
                  max={10}
                  value={formMaxRounds}
                  onChange={(e) => setFormMaxRounds(Math.max(0, Number(e.target.value) || 0))}
                  className="w-12 rounded border border-slate-200 px-1.5 py-0.5 text-center text-xs"
                />
              </label>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowStartForm(false)}
                className="rounded-lg border border-slate-200 px-3 py-1 text-xs text-slate-600 hover:bg-slate-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={starting}
                onClick={() => void handleStartRun()}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {starting && <Loader2 className="h-3 w-3 animate-spin" />}
                立即启动
              </button>
            </div>
          </div>
        )}

        {!selectedRun ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-white p-6 text-center">
            <Workflow className="mx-auto h-7 w-7 text-slate-300" />
            <div className="mt-2 text-xs font-medium text-slate-600">
              当前项目暂无研发工作流记录
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              可点击右上角「新草案」启动，或在聊天中由项目 bot 调用 tedcub_workflow 启动。
            </div>
          </div>
        ) : (
          <>
            {/* Run Overview Header */}
            <div className="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[11px] font-semibold text-slate-700">
                      {selectedRun.runId}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${runStatusBadge(selectedRun.status).className}`}
                    >
                      {runStatusBadge(selectedRun.status).label}
                    </span>
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] text-slate-600">
                      {selectedRun.profileName}
                    </span>
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] text-slate-600">
                      第 {selectedRun.currentRound}/{selectedRun.options.maxRounds} 轮
                    </span>
                  </div>
                  <div className="mt-1.5 text-xs font-medium text-slate-800">
                    {selectedRun.task}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {selectedRun.status === "paused" && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleResumeRun()}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <Play className="h-3 w-3" />
                      恢复
                    </button>
                  )}
                  {ACTIVE_STATUSES.has(selectedRun.status) &&
                    selectedRun.status !== "awaiting_final_review" && (
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleStopRun()}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                      >
                        <Square className="h-3 w-3" />
                        停止
                      </button>
                    )}
                </div>
              </div>

              {/* Latest review severity pills & worktree copy */}
              <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px]">
                <span className="rounded bg-red-50 px-1.5 py-0.5 font-mono text-[10px] text-red-700">
                  P0: {p0Count}
                </span>
                <span className="rounded bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
                  P1: {p1Count}
                </span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                  P2: {p2Count}
                </span>
                {selectedRun.worktrees.backend && (
                  <button
                    type="button"
                    onClick={() => copyText(selectedRun.worktrees.backend!.path, "后端 worktree")}
                    className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-200"
                    title={selectedRun.worktrees.backend.path}
                  >
                    <FolderGit2 className="h-3 w-3" />
                    后端 WT
                    <Copy className="h-2.5 w-2.5" />
                  </button>
                )}
                {selectedRun.worktrees.frontend && (
                  <button
                    type="button"
                    onClick={() => copyText(selectedRun.worktrees.frontend!.path, "前端 worktree")}
                    className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-200"
                    title={selectedRun.worktrees.frontend.path}
                  >
                    <FolderGit2 className="h-3 w-3" />
                    前端 WT
                    <Copy className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>

              {selectedRun.options.worktreeDegradedReason && (
                <div className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">
                  已降级主工作区串行：{selectedRun.options.worktreeDegradedReason}
                </div>
              )}
            </div>

            {/* Active Gate Card */}
            {selectedRun.activeGate && (
              <div className="rounded-xl border-2 border-rose-300 bg-rose-50/60 p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <ShieldAlert className="h-4 w-4 text-rose-600" />
                    <span className="text-xs font-semibold text-rose-900">
                      当前关口：{selectedRun.activeGate.gateId}
                    </span>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      selectedRun.activeGate.humanOnly
                        ? "bg-rose-600 text-white"
                        : "bg-amber-100 text-amber-800"
                    }`}
                  >
                    {selectedRun.activeGate.humanOnly ? "需主人拍板" : "项目 bot 自主判断中"}
                  </span>
                </div>
                <div className="text-xs text-rose-900">{selectedRun.activeGate.reason}</div>

                {/* Phase 2: Evolution & Authority Governance Panel */}
                {(selectedRun.activeGate.evolution || selectedRun.activeGate.authority) && (
                  <div className="rounded-lg border border-rose-200 bg-white/90 p-2 text-[11px] text-slate-700 space-y-1">
                    {selectedRun.activeGate.evolution && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-slate-800">
                          演化趋势：{selectedRun.activeGate.evolution.trend}
                        </span>
                        <span className="font-mono text-[10px] text-slate-500">
                          各轮阻断 [{selectedRun.activeGate.evolution.blockingCountsByRound.join(" → ")}]
                        </span>
                        {selectedRun.activeGate.evolution.consecutiveRegressionRounds > 0 && (
                          <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] text-red-700">
                            连续回归 {selectedRun.activeGate.evolution.consecutiveRegressionRounds} 轮
                          </span>
                        )}
                      </div>
                    )}
                    {selectedRun.activeGate.authority && (
                      <div className="text-[10px] text-slate-600">
                        裁决权：{selectedRun.activeGate.authority.mustEscalateToHuman ? "主人专属" : "项目 bot 可自主"}
                        {typeof selectedRun.activeGate.authority.botAutoGateRoundsRemaining === "number" && (
                          <span>
                            {" "}
                            · 自主续修剩余 {selectedRun.activeGate.authority.botAutoGateRoundsRemaining}/
                            {selectedRun.activeGate.authority.maxBotAutoGateRounds ?? 3}
                          </span>
                        )}
                      </div>
                    )}
                    {selectedRun.activeGate.rejectedBotAnswers &&
                      selectedRun.activeGate.rejectedBotAnswers.length > 0 && (
                        <div className="rounded bg-rose-50 px-2 py-1 text-[10px] text-rose-800">
                          已拦截 {selectedRun.activeGate.rejectedBotAnswers.length} 次越权自主作答并重开为主人专属关口
                        </div>
                      )}
                  </div>
                )}

                {latestReview && latestReview.findings.length > 0 && (
                  <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-lg bg-white/90 p-2">
                    {latestReview.findings.map((f, idx) => (
                      <div key={idx} className="text-[11px] text-slate-700">
                        <span
                          className={`mr-1.5 inline-block rounded px-1 py-0.2 font-mono text-[10px] font-semibold ${
                            f.severity === "P0"
                              ? "bg-red-100 text-red-700"
                              : f.severity === "P1"
                                ? "bg-amber-100 text-amber-800"
                                : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          {f.severity}/{f.owner}
                        </span>
                        <span className="font-mono text-[10px] text-slate-500">{f.location}</span>
                        <div className="mt-0.5 text-slate-700">{f.problem}</div>
                      </div>
                    ))}
                  </div>
                )}

                {selectedRun.activeGate.allowedChoices.includes("switch-model") &&
                  selectedRun.activeGate.switchCandidates &&
                  selectedRun.activeGate.switchCandidates.length > 0 && (
                    <div className="space-y-1 rounded-lg border border-indigo-200 bg-white/90 p-2">
                      <div className="text-[11px] font-medium text-indigo-800">
                        选择接替模型继续（复用原工作区）：
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {selectedRun.activeGate.switchCandidates.map((cand) => (
                          <button
                            key={`${cand.mode}:${cand.model}`}
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleGateSubmit("switch-model", undefined, cand)}
                            className="rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                          >
                            切到 {cand.mode}/{cand.model}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                <div className="flex flex-wrap gap-1.5">
                  {selectedRun.activeGate.allowedChoices.includes("summarize") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleGateSubmit("summarize")}
                      className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      进入最终总结
                    </button>
                  )}
                  {selectedRun.activeGate.allowedChoices.includes("fix-all") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleGateSubmit("fix-all")}
                      className="rounded-lg border border-sky-300 bg-white px-2.5 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-50 disabled:opacity-50"
                    >
                      按全部问题再修一轮
                    </button>
                  )}
                  {selectedRun.activeGate.allowedChoices.includes("retry") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleGateSubmit("retry")}
                      className="rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-700 disabled:opacity-50"
                    >
                      续跑重试
                    </button>
                  )}
                  {selectedRun.activeGate.allowedChoices.includes("continue") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleGateSubmit("continue")}
                      className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      继续等待长任务
                    </button>
                  )}
                  {selectedRun.activeGate.allowedChoices.includes("provide-input") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setPendingGateChoice("provide-input")}
                      className="rounded-lg border border-amber-300 bg-white px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-50"
                    >
                      补充输入
                    </button>
                  )}
                  {selectedRun.activeGate.allowedChoices.includes("instruct-backend") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setPendingGateChoice("instruct-backend")}
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                    >
                      指示后端
                    </button>
                  )}
                  {selectedRun.activeGate.allowedChoices.includes("instruct-frontend") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setPendingGateChoice("instruct-frontend")}
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                    >
                      指示前端
                    </button>
                  )}
                  {selectedRun.activeGate.allowedChoices.includes("instruct-contract") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setPendingGateChoice("instruct-contract")}
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                    >
                      修订契约
                    </button>
                  )}
                  {selectedRun.activeGate.allowedChoices.includes("stop") && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleGateSubmit("stop")}
                      className="rounded-lg border border-rose-300 bg-white px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                    >
                      停止并保留现场
                    </button>
                  )}
                </div>

                {pendingGateChoice && (
                  <div className="space-y-1.5 rounded-lg border border-slate-200 bg-white p-2">
                    <div className="text-[11px] font-medium text-slate-700">
                      填写 {pendingGateChoice} 具体指示：
                    </div>
                    <textarea
                      rows={2}
                      value={gateReason}
                      onChange={(e) => setGateReason(e.target.value)}
                      placeholder="写明需要修改的具体位置与要求..."
                      className="w-full rounded border border-slate-200 px-2 py-1 text-xs outline-none focus:border-emerald-400"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setPendingGateChoice(null);
                          setGateReason("");
                        }}
                        className="rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={!gateReason.trim() || busyAction !== null}
                        onClick={() => void handleGateSubmit(pendingGateChoice, gateReason)}
                        className="rounded bg-emerald-600 px-2.5 py-0.5 text-[11px] font-medium text-white disabled:opacity-50"
                      >
                        确认派发
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Pre-Commit Final Review Card */}
            {selectedRun.status === "awaiting_final_review" && (
              <div className="rounded-xl border-2 border-amber-300 bg-amber-50/70 p-3 space-y-2.5">
                <div className="flex items-center gap-1.5">
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                  <span className="text-xs font-semibold text-amber-900">
                    已停在提交前总审（未自动 merge / commit）
                  </span>
                </div>

                {selectedRun.finalReview.overlappingFiles.length > 0 && (
                  <div className="rounded-lg border border-red-200 bg-red-50 p-2 text-[11px] text-red-800">
                    <div className="font-semibold">
                      前后端存在 {selectedRun.finalReview.overlappingFiles.length} 个重叠文件：
                    </div>
                    <div className="mt-1 font-mono text-[10px]">
                      {selectedRun.finalReview.overlappingFiles.join(", ")}
                    </div>
                  </div>
                )}

                {selectedRun.finalReview.summaryExcerpt && (
                  <div className="max-h-36 overflow-y-auto whitespace-pre-wrap rounded-lg bg-white/90 p-2 text-[11px] text-slate-700">
                    {selectedRun.finalReview.summaryExcerpt}
                  </div>
                )}

                {selectedRun.retrospective && (
                  <div className="rounded-lg border border-amber-200 bg-white/90 p-2 text-[11px] text-slate-700 space-y-1">
                    <div className="font-medium text-slate-800">
                      结项只读复盘：
                      {selectedRun.retrospective.status === "written"
                        ? `已提取 ${selectedRun.retrospective.extractedCount} 条教训草稿`
                        : selectedRun.retrospective.status === "no_signal"
                          ? "无新增高信噪比教训"
                          : selectedRun.retrospective.status === "degraded"
                            ? "已降级放行（不影响交付）"
                            : "已跳过"}
                    </div>
                    {selectedRun.retrospective.writtenPaths.length > 0 && (
                      <div className="font-mono text-[10px] text-slate-500 break-all">
                        {selectedRun.retrospective.writtenPaths.join(" | ")}
                      </div>
                    )}
                    {selectedRun.retrospective.warning && (
                      <div className="text-[10px] text-amber-700">{selectedRun.retrospective.warning}</div>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleFinalize("mark_done")}
                    className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    标记总审完成（归档子房）
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setShowRequestChanges((v) => !v)}
                    className="rounded-lg border border-sky-300 bg-white px-2.5 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-50"
                  >
                    追加返修指示
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleFinalize("cleanup_worktrees")}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                  >
                    <Trash2 className="h-3 w-3" />
                    清理 worktree
                  </button>
                </div>

                {showRequestChanges && (
                  <div className="space-y-1.5 rounded-lg border border-slate-200 bg-white p-2">
                    <textarea
                      rows={2}
                      value={requestChangesText}
                      onChange={(e) => setRequestChangesText(e.target.value)}
                      placeholder="写明需要追加返修的具体要求..."
                      className="w-full rounded border border-slate-200 px-2 py-1 text-xs outline-none focus:border-emerald-400"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setShowRequestChanges(false)}
                        className="rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={!requestChangesText.trim() || busyAction !== null}
                        onClick={() =>
                          void handleFinalize("request_changes", {
                            instruction: requestChangesText.trim(),
                          })
                        }
                        className="rounded bg-sky-600 px-2.5 py-0.5 text-[11px] font-medium text-white disabled:opacity-50"
                      >
                        发起返修
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Cleanup worktree button for terminal runs (done/stopped/failed) */}
            {(selectedRun.status === "done" ||
              selectedRun.status === "stopped" ||
              selectedRun.status === "failed") &&
              (selectedRun.worktrees.backend?.status === "active" ||
                selectedRun.worktrees.frontend?.status === "active") && (
                <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs">
                  <span className="text-slate-600">当前 run 仍保留独立 worktree 现场</span>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleFinalize("cleanup_worktrees")}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100"
                  >
                    <Trash2 className="h-3 w-3" />
                    清理 worktree 现场
                  </button>
                </div>
              )}

            {/* Cleanup force confirmation */}
            {cleanupConfirmWarnings && (
              <div className="rounded-xl border border-red-300 bg-red-50 p-3 space-y-2 text-xs text-red-800">
                <div className="font-semibold">清理前安全告警（未提交/未合并内容）：</div>
                <ul className="list-disc pl-4 text-[11px] space-y-0.5">
                  {cleanupConfirmWarnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setCleanupConfirmWarnings(null)}
                    className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-700"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleFinalize("cleanup_worktrees", { force: true })}
                    className="rounded bg-red-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-red-700"
                  >
                    我已确认，强制清理 worktree
                  </button>
                </div>
              </div>
            )}

            {/* 5-Stage Pipeline Diagram */}
            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                5 阶段流水线（点击节点钻取阶段子房）
              </div>
              {renderStageCard("research")}
              <div className="grid grid-cols-2 gap-2">
                {renderStageCard("backend")}
                {renderStageCard("frontend")}
              </div>
              {renderStageCard("review")}
              {renderStageCard("summary")}
            </div>

            {/* Phase 2: Managed Long Tasks Card */}
            {selectedRun.longTasks && selectedRun.longTasks.length > 0 && (
              <div className="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700">
                    受管长任务 ({selectedRun.longTasks.length})
                  </span>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={async () => {
                      setBusyAction("probe_longtasks");
                      try {
                        await api.probeWorkflowLongTasks(selectedRun.runId);
                        await onRefreshRuns();
                      } catch (err) {
                        onNotice?.(err instanceof Error ? err.message : "探活失败");
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100 disabled:opacity-50"
                  >
                    <RefreshCw className="h-2.5 w-2.5" />
                    立即探活
                  </button>
                </div>
                <div className="space-y-1.5">
                  {selectedRun.longTasks.map((lt) => (
                    <div
                      key={lt.taskId}
                      className="rounded-lg border border-slate-100 bg-slate-50 p-2 text-[11px] space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[10px] font-semibold text-slate-700">
                          {lt.taskId} ({lt.stage})
                        </span>
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                            lt.status === "running"
                              ? "bg-sky-100 text-sky-700"
                              : lt.status === "done"
                                ? "bg-emerald-100 text-emerald-700"
                                : lt.status === "stopped"
                                  ? "bg-slate-200 text-slate-700"
                                  : "bg-red-100 text-red-700"
                          }`}
                        >
                          {lt.status}
                          {typeof lt.exitCode === "number" ? ` (exit=${lt.exitCode})` : ""}
                        </span>
                      </div>
                      <div className="truncate font-mono text-[10px] text-slate-500">
                        {lt.launchMode === "systemd-user" && lt.unitName
                          ? `systemd: ${lt.unitName}`
                          : `detached pid=${lt.pid ?? "?"}`}
                        {lt.processLostCount ? ` · 失联探针 ${lt.processLostCount}` : ""}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Review History Accordion */}
            {selectedRun.reviews.length > 0 && (
              <div className="rounded-xl border border-slate-200 bg-white p-3">
                <button
                  type="button"
                  onClick={() => setShowReviewHistory((v) => !v)}
                  className="flex w-full items-center justify-between text-xs font-semibold text-slate-700"
                >
                  <span>审阅轮次记录 ({selectedRun.reviews.length})</span>
                  {showReviewHistory ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </button>
                {showReviewHistory && (
                  <div className="mt-2 space-y-2">
                    {selectedRun.reviews.map((rev) => (
                      <div
                        key={`rev-${rev.round}`}
                        className="rounded-lg border border-slate-100 bg-slate-50 p-2 text-[11px] space-y-1"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-700">
                            第 {rev.round} 轮 · {rev.verdict}
                          </span>
                          <span className="text-[10px] text-slate-500">
                            阻断 {rev.blockingCount} / 建议 {rev.noteCount}
                          </span>
                        </div>
                        <div className="text-slate-600">{rev.summary}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
