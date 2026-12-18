import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Plus, RefreshCw, Workflow } from "lucide-react";
import {
  api,
  isWorkflowSubRoom,
  type VirtualRoom,
  type WorkflowProfilesFile,
  type WorkflowRunState,
} from "../../api";
import {
  compareWorkflowRuns,
  formatWorkflowDisplayLabel,
  isWorkflowNeedsHuman,
  resolveWorkflowDisplayMeta,
} from "../../utils/workflow-overview-model";
import {
  ACTIVE_WORKFLOW_STATUSES,
  DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS,
  DEFAULT_MAX_TOTAL_REPAIR_ROUNDS,
  HOST_VERIFICATION_READY_HINT_ZH,
  formatBotInterventionBadgeLabel,
  formatConvergenceFuseProgress,
  getBotInterventionQuota,
  getWorkflowConvergenceFuseInfo,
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
  const [formTitle, setFormTitle] = useState("");
  const [formTask, setFormTask] = useState("");
  const [formConstraints, setFormConstraints] = useState("");
  const [formProfile, setFormProfile] = useState("default");
  const [formUseWorktree, setFormUseWorktree] = useState(true);
  const [formGateMode, setFormGateMode] = useState<"bot-auto" | "human">("bot-auto");
  const [formMaxRounds, setFormMaxRounds] = useState(5);
  const [formMaxTotalRepairRounds, setFormMaxTotalRepairRounds] = useState(
    DEFAULT_MAX_TOTAL_REPAIR_ROUNDS,
  );
  const [
    formMaxConsecutiveStagnantBotInterventions,
    setFormMaxConsecutiveStagnantBotInterventions,
  ] = useState(DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS);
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
    if (
      !Number.isInteger(formMaxTotalRepairRounds) ||
      formMaxTotalRepairRounds < 1 ||
      formMaxTotalRepairRounds > 50
    ) {
      setStartError("累计返修保险丝上限须为 1–50 的整数。");
      return;
    }
    if (
      !Number.isInteger(formMaxConsecutiveStagnantBotInterventions) ||
      formMaxConsecutiveStagnantBotInterventions < 1 ||
      formMaxConsecutiveStagnantBotInterventions > 20
    ) {
      setStartError("连续无进展干预保险丝上限须为 1–20 的整数。");
      return;
    }
    setStarting(true);
    setStartError(null);
    try {
      const trimmedTitle = formTitle.trim();
      const res = await api.startWorkflowRun({
        projectRoomId: projectRoom.id,
        projectRoot: root,
        task,
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        constraints: formConstraints.trim() || undefined,
        profile: formProfile,
        useWorktree: formUseWorktree,
        gateMode: formGateMode,
        maxRounds: formMaxRounds,
        maxTotalRepairRounds: formMaxTotalRepairRounds,
        maxConsecutiveStagnantBotInterventions: formMaxConsecutiveStagnantBotInterventions,
        skipBackend: formSkipBackend,
        skipFrontend: formSkipFrontend,
      });
      if (res.rooms) onRoomsUpdated?.(res.rooms);
      setSelectedRunId(res.run.runId);
      setShowStartForm(false);
      setFormTitle("");
      setFormTask("");
      setFormConstraints("");
      onNotice?.(`已启动工作流 ${formatWorkflowDisplayLabel(res.run)}`);
      await onRefreshRuns();
    } catch (err) {
      setStartError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  }, [
    projectRoom,
    formProjectRoot,
    formTitle,
    formTask,
    formConstraints,
    formProfile,
    formUseWorktree,
    formGateMode,
    formMaxRounds,
    formMaxTotalRepairRounds,
    formMaxConsecutiveStagnantBotInterventions,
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
              const convergenceFuse = getWorkflowConvergenceFuseInfo(run);
              const isFuseTriggered = convergenceFuse.triggered && !needsHuman;
              const isAutoBotGate = run.status === "waiting_gate" && !needsHuman;
              const displayMeta = resolveWorkflowDisplayMeta(run);
              return (
                <button
                  key={run.runId}
                  type="button"
                  title={
                    isFuseTriggered
                      ? `${displayMeta.displayTitle} · 防烧光收口审查中 · ${formatConvergenceFuseProgress(convergenceFuse, true)}`
                      : waitingHost
                        ? `${displayMeta.displayTitle} · ${HOST_VERIFICATION_READY_HINT_ZH}`
                        : waitingBotIntervention && botInterventionQuota
                          ? `${displayMeta.displayTitle} · ${formatBotInterventionBadgeLabel(botInterventionQuota, true)}`
                          : `${displayMeta.displayTitle} (${run.runId})`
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
                        : isFuseTriggered
                          ? "bg-slate-400"
                          : run.status === "running" || isAutoBotGate
                            ? "animate-pulse bg-sky-500"
                            : "bg-amber-400"
                    }`}
                  />
                  <span className="max-w-[140px] truncate font-medium">
                    {displayMeta.displayTitle}
                  </span>
                  <span className="font-mono text-[9.5px] text-slate-400">
                    #{displayMeta.shortRunId}
                  </span>
                  {isFuseTriggered && (
                    <span className="rounded bg-slate-200 px-1 py-0.2 text-[9.5px] font-medium text-slate-700">
                      防烧光收口
                    </span>
                  )}
                  {!isFuseTriggered && waitingHost && (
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
                  {!isFuseTriggered && waitingBotIntervention && botInterventionQuota && (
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
                          : "Bot 自主把关"}
                    </span>
                  )}
                  {!isFuseTriggered &&
                    !waitingHost &&
                    !waitingBotIntervention &&
                    run.status === "waiting_gate" && (
                      <span
                        className={`rounded px-1 py-0.2 text-[9.5px] font-medium ${
                          needsHuman
                            ? "bg-rose-100 text-rose-700"
                            : "bg-sky-100 text-sky-700"
                        }`}
                      >
                        {needsHuman ? "待主人处理" : "Bot 自主把关"}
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
                {historyRuns.map((r) => {
                  const meta = resolveWorkflowDisplayMeta(r);
                  return (
                    <option key={r.runId} value={r.runId}>
                      [{runStatusBadge(r.status, r.activeGate).label}] {meta.displayTitle} (#{meta.shortRunId})
                    </option>
                  );
                })}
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
              <label className="block text-[11px] text-slate-600">
                工作流短标题（可选，10–24 字）
              </label>
              <input
                type="text"
                aria-label="工作流短标题"
                maxLength={40}
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                placeholder="留空时自动从提案或任务描述提炼短标题"
                className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs outline-none focus:border-emerald-400"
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
                  <option value="bot-auto">bot-auto（项目 Bot 全权中间把关 + 保险丝）</option>
                  <option value="human">human（每轮关口均由主人拍板）</option>
                </select>
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-[10.5px] text-slate-600">
              {formGateMode === "bot-auto"
                ? "bot-auto 模式下项目 Bot 全权处理常规中间关口；触及保险丝时静默收口审查，仅最终总审、工作区冲突、候选全挂或主动升级提醒主人。"
                : "human 模式保持原有行为：每个中间关口与最终总审均需主人亲自拍板。"}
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
                自动返修检查点
                <input
                  type="number"
                  aria-label="自动返修检查点"
                  min={0}
                  max={20}
                  value={formMaxRounds}
                  onChange={(e) => setFormMaxRounds(Math.max(0, Number(e.target.value) || 0))}
                  className="w-12 rounded border border-slate-200 px-1.5 py-0.5 text-center text-xs"
                />
              </label>
              <label className="flex items-center gap-1">
                累计返修保险丝
                <input
                  type="number"
                  aria-label="累计返修保险丝"
                  min={1}
                  max={50}
                  value={formMaxTotalRepairRounds}
                  onChange={(e) => setFormMaxTotalRepairRounds(Number(e.target.value))}
                  className="w-12 rounded border border-slate-200 px-1.5 py-0.5 text-center text-xs"
                />
              </label>
              <label className="flex items-center gap-1">
                连续无进展干预保险丝
                <input
                  type="number"
                  aria-label="连续无进展干预保险丝"
                  min={1}
                  max={20}
                  value={formMaxConsecutiveStagnantBotInterventions}
                  onChange={(e) =>
                    setFormMaxConsecutiveStagnantBotInterventions(Number(e.target.value))
                  }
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
