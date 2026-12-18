import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Plus, RefreshCw, Workflow } from "lucide-react";
import {
  api,
  isWorkflowSubRoom,
  type VirtualRoom,
  type WorkflowProfilesFile,
  type WorkflowRunState,
} from "../../api";
import { compareWorkflowRuns, isWorkflowNeedsHuman } from "../../utils/workflow-overview-model";
import {
  ACTIVE_WORKFLOW_STATUSES,
  HOST_VERIFICATION_READY_HINT_ZH,
  formatBotInterventionBadgeLabel,
  getBotInterventionQuota,
  isRunWaitingBotIntervention,
  isRunWaitingHostVerification,
  runStatusBadge,
  type WorkflowStageLivePatch,
} from "./workflow-view-helpers";
import { WorkflowRunDetailBody } from "./WorkflowRunDetailBody";

export type { WorkflowStageLivePatch };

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
      .sort(compareWorkflowRuns);
  }, [workflowRuns, projectRoom]);

  const activeRuns = useMemo(
    () => projectRuns.filter((r) => ACTIVE_WORKFLOW_STATUSES.has(r.status)),
    [projectRuns],
  );
  const historyRuns = useMemo(
    () => projectRuns.filter((r) => !ACTIVE_WORKFLOW_STATUSES.has(r.status)),
    [projectRuns],
  );

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [profilesFile, setProfilesFile] = useState<WorkflowProfilesFile | null>(null);
  const [showStartForm, setShowStartForm] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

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

  const handleStartRun = useCallback(async () => {
    if (!projectRoom) return;
    const root = formProjectRoot.trim();
    const task = formTask.trim();
    if (!root || !task) {
      setStartError("请填写项目物理路径和研发任务描述。");
      return;
    }
    setStarting(true);
    setStartError(null);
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
      setStartError(err instanceof Error ? err.message : String(err));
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

  if (!projectRoom) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-slate-400">
        请先选择一个项目房间查看工作流。
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-slate-50/60">
      {/* Top Bar: Multi-Run Switcher + History Dropdown + Launch Button */}
      <div className="shrink-0 border-b border-slate-200 bg-white px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Workflow className="h-4 w-4 shrink-0 text-emerald-600" />
            <span className="truncate text-xs font-semibold text-slate-800">
              {projectRoom.name} · 研发工作流
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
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
              onClick={() => {
                setShowStartForm((v) => !v);
                setStartError(null);
              }}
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
              const needsHuman = isWorkflowNeedsHuman(run);
              const waitingHost = isRunWaitingHostVerification(run);
              const waitingBotIntervention = isRunWaitingBotIntervention(run);
              const botInterventionQuota = waitingBotIntervention
                ? getBotInterventionQuota(run)
                : null;
              return (
                <button
                  key={run.runId}
                  type="button"
                  title={
                    waitingHost
                      ? HOST_VERIFICATION_READY_HINT_ZH
                      : waitingBotIntervention && botInterventionQuota
                        ? formatBotInterventionBadgeLabel(botInterventionQuota, true)
                        : run.task
                  }
                  onClick={() => setSelectedRunId(run.runId)}
                  className={`flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                    isSelected
                      ? "border-emerald-500 bg-emerald-50 font-medium text-emerald-900"
                      : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      needsHuman
                        ? "animate-pulse bg-rose-500"
                        : run.status === "running" || (waitingBotIntervention && !needsHuman)
                          ? "animate-pulse bg-sky-500"
                          : "bg-amber-400"
                    }`}
                  />
                  <span className="font-mono text-[10px]">#{run.runId.slice(-4)}</span>
                  <span className="max-w-[110px] truncate">{run.task}</span>
                  {waitingHost && (
                    <span
                      className={`rounded px-1 py-0.2 text-[9.5px] font-medium ${
                        needsHuman
                          ? "bg-rose-100 text-rose-700"
                          : "bg-indigo-100 text-indigo-700"
                      }`}
                    >
                      {needsHuman ? "宿主验证·接管" : "待宿主验证"}
                    </span>
                  )}
                  {waitingBotIntervention && botInterventionQuota && (
                    <span
                      className={`rounded px-1 py-0.2 text-[9.5px] font-medium ${
                        needsHuman
                          ? "bg-rose-100 text-rose-700"
                          : "bg-sky-100 text-sky-700"
                      }`}
                    >
                      {needsHuman
                        ? "干预·待接管"
                        : botInterventionQuota.max > 0 && !botInterventionQuota.exhausted
                          ? `bot 干预 ${botInterventionQuota.current}/${botInterventionQuota.max}`
                          : "bot 干预中"}
                    </span>
                  )}
                </button>
              );
            })}
            {historyRuns.length > 0 && (
              <select
                aria-label="历史工作流记录"
                value={
                  selectedRun && !ACTIVE_WORKFLOW_STATUSES.has(selectedRun.status)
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
        {startError && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {startError}
          </div>
        )}

        {/* Quick Start Form */}
        {showStartForm && (
          <div className="space-y-2.5 rounded-xl border border-emerald-200 bg-white p-3 shadow-xs">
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
                  {Object.keys(
                    profilesFile?.profiles || {
                      default: true,
                      "local-only": true,
                      "magpie-only": true,
                    },
                  ).map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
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
          <WorkflowRunDetailBody
            key={selectedRun.runId}
            run={selectedRun}
            liveStageByKey={liveStageByKey}
            activeRoomId={activeRoom?.id ?? null}
            showOverviewHeader
            onOpenStageSubRoom={onOpenStageSubRoom}
            onRefreshRuns={onRefreshRuns}
            onRoomsUpdated={onRoomsUpdated}
            onNotice={onNotice}
          />
        )}
      </div>
    </div>
  );
};
