import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import {
  api,
  type ScheduledTask,
  type ScheduledTaskMode,
  type VirtualRoom,
} from "../../api";
import { PersonaAvatar } from "../../components/PersonaAvatar";
import { useAppPreferences } from "../../preferences";
import { isTaskRoomDeleted } from "../../utils/bootstrap";
import {
  computeScheduleIndicator,
  filterVisibleScheduledTasks,
  formatCountdownCapsule,
  formatDateTimeFull,
  formatElapsedDayBadge,
  getTaskStatusBadge,
  getTaskUnreadTone,
  isProgrammaticWaitTask,
  sortScheduledTasks,
  type ScheduleIndicatorState,
} from "./scheduleDisplay";
import { useCountdownNowMs } from "./useCountdownNowMs";

const MAX_VISIBLE_TASKS = 50;

function formatCountdown(iso: string | null | undefined, nowMs: number, isEn: boolean): string {
  if (!iso) return "";
  const diffSec = Math.round((Date.parse(iso) - nowMs) / 1000);
  if (!Number.isFinite(diffSec)) return "";
  if (diffSec < -60) return isEn ? "Pending" : "待补触发";
  if (diffSec <= 0) return isEn ? "Due now" : "即将触发";
  if (diffSec < 60) return isEn ? `in ${diffSec}s` : `${diffSec} 秒后`;
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return isEn ? `in ${mins}m` : `${mins} 分钟后`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) {
    return isEn
      ? remMins > 0
        ? `in ${hrs}h ${remMins}m`
        : `in ${hrs}h`
      : remMins > 0
        ? `${hrs} 小时 ${remMins} 分后`
        : `${hrs} 小时后`;
  }
  const days = Math.floor(hrs / 24);
  return isEn ? `in ${days}d` : `${days} 天后`;
}

function describeScheduleRule(task: ScheduledTask, isEn: boolean): string {
  if (task.kind === "once") {
    return isEn ? "Once" : "单次";
  }
  if (task.kind === "interval") {
    const sec = task.intervalSeconds || 60;
    if (sec % 3600 === 0) return isEn ? `Every ${sec / 3600}h` : `每 ${sec / 3600} 小时`;
    if (sec % 60 === 0) return isEn ? `Every ${sec / 60}m` : `每 ${sec / 60} 分钟`;
    return isEn ? `Every ${sec}s` : `每 ${sec} 秒`;
  }
  return `Cron · ${task.cronExpr || "* * * * *"}`;
}

function formatScheduleError(
  raw: string,
  isEn: boolean,
): { isStaleBackend: boolean; title: string; detail: string } {
  const normalized = raw.trim();
  if (/^not found$/i.test(normalized) || /\b404\b/.test(normalized)) {
    return {
      isStaleBackend: true,
      title: isEn
        ? "Scheduler service needs a core restart"
        : "定时接口尚未就绪（当前核心服务版本较旧）",
      detail: isEn
        ? "The running backend process does not expose /api/schedules yet. Restart Tedcub or the local core server, then click Retry."
        : "当前连接的后台进程尚未启用最新定时路由，请重启一次 Tedcub 客户端或本地核心服务后点击「重试」。",
    };
  }
  return {
    isStaleBackend: false,
    title: isEn ? "Unable to sync schedules" : "定时数据同步失败",
    detail: normalized || (isEn ? "Unknown error" : "未知错误"),
  };
}

/**
 * Schedule viewer (`SchedulerTab`) with clear separation between pending/error items and completed history.
 * - Unread dots only highlight errors or genuinely overdue missed schedules (never completed history).
 * - Supports quick Pause/Resume, Run Now / Retry, Clear Completed, and full error/result inspection.
 */
export function SchedulerTab({
  activeRoom,
  allRooms,
  roomsLoading = false,
  roomsLoadFailed = false,
  runningRoomIds = [],
  refreshSignal = 0,
  preferredMode = null,
  preferredModeSeq = 0,
  focusTaskId = null,
  focusTaskSeq = 0,
  onJumpToRoom,
  onIndicatorChanged,
  onTasksChanged,
}: {
  activeRoom?: VirtualRoom | null;
  allRooms: VirtualRoom[];
  roomsLoading?: boolean;
  roomsLoadFailed?: boolean;
  runningRoomIds?: string[];
  refreshSignal?: number;
  preferredMode?: ScheduledTaskMode | null;
  preferredModeSeq?: number;
  focusTaskId?: string | null;
  focusTaskSeq?: number;
  onJumpToRoom?: (roomId: string) => void;
  onIndicatorChanged?: (indicator: ScheduleIndicatorState) => void;
  onTasksChanged?: (tasks: ScheduledTask[]) => void;
}) {
  const { language } = useAppPreferences();
  const isEn = language === "en";

  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [markingAllViewed, setMarkingAllViewed] = useState(false);
  const [clearingCompleted, setClearingCompleted] = useState(false);
  const [completedExpanded, setCompletedExpanded] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [modeTab, setModeTab] = useState<ScheduledTaskMode>(preferredMode || "notify");
  const [expandedTaskIds, setExpandedTaskIds] = useState<Record<string, boolean>>({});
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [justTriggeredIds, setJustTriggeredIds] = useState<Record<string, number>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const taskCardRefs = React.useRef<Record<string, HTMLDivElement | null>>({});
  const userPickedTabRef = React.useRef(Boolean(preferredMode));
  const autoPickedInitialTabRef = React.useRef(false);
  const onIndicatorChangedRef = React.useRef(onIndicatorChanged);
  onIndicatorChangedRef.current = onIndicatorChanged;
  const onTasksChangedRef = React.useRef(onTasksChanged);
  onTasksChangedRef.current = onTasksChanged;

  const hasActiveCountdown = useMemo(
    () =>
      tasks.some(
        (t) =>
          t.status === "active" &&
          Boolean(t.nextRunAt) &&
          (isProgrammaticWaitTask(t) || Date.parse(t.nextRunAt!) - Date.now() <= 120_000),
      ),
    [tasks],
  );
  const nowMs = useCountdownNowMs(hasActiveCountdown);

  useEffect(() => {
    if (preferredMode && preferredModeSeq > 0) {
      userPickedTabRef.current = true;
      setModeTab(preferredMode);
    }
  }, [preferredMode, preferredModeSeq]);

  useEffect(() => {
    if (!focusTaskId || focusTaskSeq <= 0) return;
    const matched = tasks.find((t) => t.id === focusTaskId);
    if (!matched) return;
    const targetMode: ScheduledTaskMode = matched.mode === "notify" ? "notify" : "execute";
    userPickedTabRef.current = true;
    setModeTab(targetMode);
    setFocusedTaskId(matched.id);
    const raf = window.requestAnimationFrame(() => {
      taskCardRefs.current[matched.id]?.scrollIntoView({
        block: "nearest",
        behavior: "smooth",
      });
    });
    const timer = window.setTimeout(() => {
      setFocusedTaskId((curr) => (curr === matched.id ? null : curr));
    }, 2200);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [focusTaskId, focusTaskSeq, tasks]);

  useEffect(() => {
    if (!actionNotice) return;
    const timer = window.setTimeout(() => setActionNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [actionNotice]);

  const activeRoomMatchIds = useMemo(() => {
    const ids = new Set<string>();
    if (!activeRoom) return ids;
    ids.add(activeRoom.id);
    if (activeRoom.kind === "group") {
      for (const r of allRooms) {
        if (r.kind === "direct" && r.parentGroupId === activeRoom.id) {
          ids.add(r.id);
        }
      }
    }
    return ids;
  }, [activeRoom, allRooms]);

  const runningRoomSet = useMemo(() => new Set(runningRoomIds), [runningRoomIds]);

  const roomsById = useMemo(
    () => new Map(allRooms.map((r) => [r.id, r])),
    [allRooms],
  );

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listSchedules();
      const visible = sortScheduledTasks(filterVisibleScheduledTasks(res.tasks));
      setTasks(visible);
      setErrorMsg(null);
      const nextIndicator = computeScheduleIndicator(res.tasks);
      onIndicatorChangedRef.current?.(nextIndicator);
      onTasksChangedRef.current?.(res.tasks);

      // Auto-select the most relevant tab once on mount when user hasn't picked one yet
      if (!autoPickedInitialTabRef.current && !userPickedTabRef.current && !focusTaskId) {
        autoPickedInitialTabRef.current = true;
        const notifyPending = visible.filter(
          (t) => t.mode === "notify" && t.status !== "completed",
        ).length;
        const executePending = visible.filter(
          (t) => t.mode !== "notify" && t.status !== "completed",
        ).length;
        const notifyTotal = visible.filter((t) => t.mode === "notify").length;
        const executeTotal = visible.filter((t) => t.mode !== "notify").length;
        const notifyUrgent =
          nextIndicator.unreadExpiredByMode.notify + nextIndicator.todayPendingByMode.notify;
        const executeUrgent =
          nextIndicator.unreadExpiredByMode.execute + nextIndicator.todayPendingByMode.execute;
        setModeTab((curr) => {
          if (curr === "notify" && executeUrgent > 0 && notifyUrgent === 0) return "execute";
          if (curr === "execute" && notifyUrgent > 0 && executeUrgent === 0) return "notify";
          if (curr === "notify" && notifyPending === 0 && executePending > 0) return "execute";
          if (curr === "execute" && executePending === 0 && notifyPending > 0) return "notify";
          if (curr === "notify" && notifyTotal === 0 && executeTotal > 0) return "execute";
          if (curr === "execute" && executeTotal === 0 && notifyTotal > 0) return "notify";
          return curr;
        });
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [focusTaskId]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, refreshSignal]);

  const notifyPendingCount = useMemo(
    () => tasks.filter((t) => t.mode === "notify" && t.status !== "completed").length,
    [tasks],
  );
  const executePendingCount = useMemo(
    () => tasks.filter((t) => t.mode !== "notify" && t.status !== "completed").length,
    [tasks],
  );

  const filteredTasks = useMemo(
    () => tasks.filter((t) => (t.mode === "notify" ? "notify" : "execute") === modeTab),
    [tasks, modeTab],
  );

  const indicator = useMemo(
    () => computeScheduleIndicator(tasks, nowMs),
    [tasks, nowMs],
  );

  const unreadInTab = useMemo(
    () => filteredTasks.filter((t) => getTaskUnreadTone(t, nowMs) !== null),
    [filteredTasks, nowMs],
  );

  const visibleTasks = useMemo(
    () => filteredTasks.slice(0, MAX_VISIBLE_TASKS),
    [filteredTasks],
  );

  const pendingOrErrorTasks = useMemo(
    () => visibleTasks.filter((t) => t.status !== "completed"),
    [visibleTasks],
  );

  const completedTasks = useMemo(
    () => visibleTasks.filter((t) => t.status === "completed"),
    [visibleTasks],
  );

  const markTaskViewed = useCallback(
    (task: ScheduledTask) => {
      if (getTaskUnreadTone(task, nowMs) === null) return;
      const viewedAt = new Date().toISOString();
      setTasks((prev) => {
        const next = prev.map((t) => (t.id === task.id ? { ...t, viewedAt } : t));
        onIndicatorChangedRef.current?.(computeScheduleIndicator(next, Date.now()));
        onTasksChangedRef.current?.(next);
        return next;
      });
      void api.updateSchedule(task.id, { viewed: true }).catch(() => {});
    },
    [nowMs],
  );

  const handleMarkAllViewedInTab = async () => {
    if (unreadInTab.length === 0 || markingAllViewed) return;
    setMarkingAllViewed(true);
    const viewedAt = new Date().toISOString();
    const ids = new Set(unreadInTab.map((t) => t.id));
    setTasks((prev) => {
      const next = prev.map((t) => (ids.has(t.id) ? { ...t, viewedAt } : t));
      onIndicatorChangedRef.current?.(computeScheduleIndicator(next, Date.now()));
      onTasksChangedRef.current?.(next);
      return next;
    });
    try {
      await Promise.all(
        unreadInTab.map((t) => api.updateSchedule(t.id, { viewed: true })),
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setMarkingAllViewed(false);
    }
  };

  const handleClearCompleted = async () => {
    if (completedTasks.length === 0 || clearingCompleted) return;
    setClearingCompleted(true);
    try {
      await api.clearCompletedSchedules(modeTab);
      await loadTasks();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setClearingCompleted(false);
    }
  };

  const handleTogglePause = async (task: ScheduledTask) => {
    setBusyId(task.id);
    try {
      const nextStatus = task.status === "paused" ? "active" : "paused";
      await api.updateSchedule(task.id, { status: nextStatus });
      await loadTasks();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRunNow = async (task: ScheduledTask) => {
    setBusyId(task.id);
    markTaskViewed(task);
    try {
      const res = await api.runScheduleNow(task.id);
      if (!res.started) {
        setActionNotice(
          res.reason ||
            (isEn ? "Target chat is currently busy, try again shortly." : "目标会话当前正在对话中，请稍后再试"),
        );
        return;
      }
      if (task.mode === "execute") {
        setJustTriggeredIds((prev) => ({ ...prev, [task.id]: Date.now() }));
        window.setTimeout(() => {
          setJustTriggeredIds((prev) => {
            const copy = { ...prev };
            delete copy[task.id];
            return copy;
          });
        }, 4000);
        setActionNotice(
          isEn
            ? `Triggered "${task.title}" in ${task.roomName || "chat"}`
            : `已触发「${task.title}」，请在对应会话查看执行进度`,
        );
      } else {
        setActionNotice(
          isEn
            ? `Notification sent to ${task.roomName || "chat"}`
            : `已向 ${task.roomName || "会话"} 发送提醒`,
        );
      }
      await loadTasks();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (task: ScheduledTask) => {
    setBusyId(task.id);
    try {
      await api.deleteSchedule(task.id);
      await loadTasks();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const parsedError = errorMsg ? formatScheduleError(errorMsg, isEn) : null;

  const renderTaskCard = (task: ScheduledTask) => {
    const isBusy = busyId === task.id;
    const isPaused = task.status === "paused";
    const isCompleted = task.status === "completed";
    const isError = task.status === "error" || (task.status === "active" && task.lastRunStatus === "error");
    const isExpanded = Boolean(expandedTaskIds[task.id]);
    const unreadTone = getTaskUnreadTone(task, nowMs);
    const hasPrompt = Boolean(task.prompt?.trim());
    const hasDetails = Boolean(
      hasPrompt || task.lastError?.trim() || task.lastResultPreview?.trim(),
    );
    const handleCardClick = () => {
      markTaskViewed(task);
      if (hasDetails) {
        setExpandedTaskIds((prev) => ({
          ...prev,
          [task.id]: !prev[task.id],
        }));
      }
    };
    const taskRoom = roomsById.get(task.roomId);
    const roomDeleted = isTaskRoomDeleted(taskRoom, { roomsLoading, roomsLoadFailed });
    const fallbackPersona =
      (task.personaId
        ? taskRoom?.personas.find((p) => p.id === task.personaId)
        : undefined) ||
      taskRoom?.personas.find(
        (p) => p.id === taskRoom.primaryPersonaId || p.id === taskRoom.activePersonaId,
      ) ||
      taskRoom?.personas[0];
    const ownerName = task.personaName || fallbackPersona?.name || task.roomName;
    const ownerAvatar = task.personaAvatar || fallbackPersona?.avatar || taskRoom?.icon;
    const targetLabel =
      task.roomName && ownerName && task.roomName !== ownerName
        ? task.roomName.includes(ownerName)
          ? task.roomName
          : `${ownerName} · ${task.roomName}`
        : ownerName || task.roomName;
    const displayDateIso =
      isCompleted || task.status === "error"
        ? task.lastRunAt || task.runAt || task.nextRunAt || task.updatedAt
        : task.nextRunAt || task.runAt || task.lastRunAt;
    const statusBadge = getTaskStatusBadge(task, nowMs, isEn);
    const elapsedBadge = formatElapsedDayBadge(task, nowMs, isEn);
    const isProgrammaticWait = isProgrammaticWaitTask(task);
    const isCurrentRoomActiveExec =
      isProgrammaticWait &&
      task.status === "active" &&
      activeRoomMatchIds.has(task.roomId);
    const isFocusedCard = focusedTaskId === task.id;
    const nextRunMs = task.nextRunAt ? Date.parse(task.nextRunAt) : NaN;
    const isLiveRunning =
      !isCompleted &&
      !isPaused &&
      (Boolean(justTriggeredIds[task.id]) ||
        (task.mode === "execute" &&
          task.status === "active" &&
          runningRoomSet.has(task.roomId) &&
          Number.isFinite(nextRunMs) &&
          nextRunMs <= nowMs + 5_000));
    const liveCapsuleCountdown =
      isProgrammaticWait && task.status === "active" && Number.isFinite(nextRunMs)
        ? formatCountdownCapsule(nextRunMs, nowMs, isEn)
        : "";

    return (
      <div
        key={task.id}
        ref={(el) => {
          if (el) {
            taskCardRefs.current[task.id] = el;
          } else {
            delete taskCardRefs.current[task.id];
          }
        }}
        className={`min-w-0 overflow-hidden rounded-xl border px-3 py-2 transition ${
          isFocusedCard
            ? "border-amber-300 bg-amber-50/70 ring-2 ring-amber-200/80"
            : isError
              ? "border-rose-200/90 bg-rose-50/35 hover:border-rose-300"
              : isCompleted
                ? "border-slate-200/70 bg-slate-50/60 hover:border-slate-300/80"
                : isCurrentRoomActiveExec
                  ? "border-amber-200/90 bg-amber-50/50 hover:border-amber-300"
                  : "border-slate-200/80 bg-white hover:border-slate-300/80"
        } ${isPaused ? "opacity-75" : ""}`}
      >
        <div className="flex min-w-0 items-start justify-between gap-1.5">
          <button
            type="button"
            onClick={handleCardClick}
            className="min-w-0 flex-1 cursor-pointer text-left"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {unreadTone && (
                <span
                  title={
                    isEn
                      ? "Needs attention (click to mark viewed)"
                      : "异常或逾期待处理（点击查看后消除）"
                  }
                  className="h-2 w-2 shrink-0 rounded-full bg-rose-500"
                />
              )}
              <span
                className={`truncate text-[12.5px] font-medium ${
                  isCompleted ? "text-slate-700" : "text-slate-900"
                }`}
              >
                {task.title}
              </span>
              {isLiveRunning && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-teal-50 px-1.5 py-0.5 text-[10px] font-medium text-teal-700">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-teal-500" />
                  <span>{isEn ? "Running" : "执行中"}</span>
                </span>
              )}
              {isCurrentRoomActiveExec && (
                <span className="shrink-0 rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                  {isEn ? "This chat" : "当前会话"}
                </span>
              )}
              {task.purpose === "self_check" ? (
                <span className="shrink-0 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                  {isEn
                    ? `Self-check #${task.selfCheckMeta?.attempt ?? 1}/${task.selfCheckMeta?.maxAttempts ?? 8}`
                    : `后台复查 #${task.selfCheckMeta?.attempt ?? 1}/${task.selfCheckMeta?.maxAttempts ?? 8}`}
                </span>
              ) : (
                isProgrammaticWait &&
                task.status === "active" && (
                  <span className="shrink-0 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                    {isEn ? "Auto-wait" : "临时续跑"}
                  </span>
                )
              )}
              {statusBadge && (
                <span
                  className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                    statusBadge.variant === "completed"
                      ? "bg-emerald-50 text-emerald-700"
                      : statusBadge.variant === "error"
                        ? "bg-rose-100/80 text-rose-700"
                        : "bg-slate-100 text-slate-600"
                  }`}
                >
                  {statusBadge.label}
                </span>
              )}
              {elapsedBadge && (
                <span
                  className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                    elapsedBadge.tone === "today"
                      ? "bg-sky-50 text-sky-700"
                      : "bg-amber-50 text-amber-700"
                  }`}
                >
                  {elapsedBadge.label}
                </span>
              )}
            </div>

            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-slate-500">
              <span className="inline-flex shrink-0 items-center gap-1 text-slate-700">
                <CalendarClock className="h-3 w-3 text-slate-400" />
                <span>{formatDateTimeFull(displayDateIso, isEn, nowMs)}</span>
              </span>
              <span className="shrink-0 text-slate-400">
                {describeScheduleRule(task, isEn)}
              </span>
              {task.status === "active" && task.nextRunAt && (
                <span
                  className={`shrink-0 text-[10.5px] font-medium ${
                    liveCapsuleCountdown
                      ? "inline-flex items-center rounded-full bg-amber-50 px-1.5 py-[1px] font-mono text-[10px] font-semibold tabular-nums text-amber-700 ring-1 ring-amber-200/80"
                      : "text-amber-600"
                  }`}
                >
                  {liveCapsuleCountdown || formatCountdown(task.nextRunAt, nowMs, isEn)}
                </span>
              )}
              {task.runCount > 0 && (
                <span className="shrink-0 text-[10.5px] text-slate-400">
                  · {isEn ? `${task.runCount} runs` : `已触发 ${task.runCount} 次`}
                </span>
              )}
            </div>
          </button>

          <div className="flex shrink-0 items-center gap-0.5">
            {!isCompleted && !isProgrammaticWait && !roomDeleted && (
              <>
                {isError ? (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleRunNow(task)}
                    title={isEn ? "Retry now" : "立即重试"}
                    aria-label={isEn ? "Retry now" : "立即重试"}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-rose-500 transition hover:bg-rose-50 hover:text-rose-700 disabled:opacity-40"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                ) : isPaused ? (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleTogglePause(task)}
                    title={isEn ? "Resume" : "恢复"}
                    aria-label={isEn ? "Resume" : "恢复"}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-emerald-50 hover:text-emerald-600 disabled:opacity-40"
                  >
                    <Play className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleRunNow(task)}
                      title={
                        task.mode === "notify"
                          ? isEn
                            ? "Send reminder now"
                            : "立即发送"
                          : isEn
                            ? "Run now"
                            : "立即执行"
                      }
                      aria-label={isEn ? "Run now" : "立即执行"}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-emerald-50 hover:text-emerald-600 disabled:opacity-40"
                    >
                      <Play className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleTogglePause(task)}
                      title={isEn ? "Pause" : "暂停"}
                      aria-label={isEn ? "Pause" : "暂停"}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-amber-50 hover:text-amber-600 disabled:opacity-40"
                    >
                      <Pause className="h-3 w-3" />
                    </button>
                  </>
                )}
              </>
            )}
            {hasDetails && (
              <button
                type="button"
                onClick={handleCardClick}
                aria-expanded={isExpanded}
                title={
                  isExpanded
                    ? isEn
                      ? "Collapse details"
                      : "收起详情"
                    : isEn
                      ? "Expand details"
                      : "展开详情"
                }
                aria-label={
                  isExpanded
                    ? isEn
                      ? "Collapse details"
                      : "收起详情"
                    : isEn
                      ? "Expand details"
                      : "展开详情"
                }
                className={`flex h-6 w-6 items-center justify-center rounded-md transition ${
                  isExpanded
                    ? "bg-slate-100 text-slate-700 hover:bg-slate-200/80"
                    : "text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                }`}
              >
                {isExpanded ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleDelete(task)}
              title={isEn ? "Delete" : "删除"}
              aria-label={isEn ? "Delete" : "删除"}
              className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {isExpanded && hasDetails && (
          <div className="mt-2 min-w-0 space-y-1.5 overflow-hidden rounded-lg bg-slate-50/90 px-2.5 py-2 text-[11.5px] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-slate-600">
            {hasPrompt && <div>{task.prompt}</div>}
            {task.lastError && (
              <div className="rounded-md border border-rose-200/80 bg-rose-50/80 px-2 py-1.5 text-[11px] text-rose-700">
                <span className="font-medium">
                  {isEn ? "Last error: " : "最近异常："}
                </span>
                <span>{task.lastError}</span>
              </div>
            )}
            {!task.lastError && task.lastResultPreview && (
              <div className="border-t border-slate-200/70 pt-1.5 text-[11px] text-slate-500">
                <span className="font-medium text-slate-600">
                  {isEn ? "Last result" : "最近结果"}
                  {task.lastRunAt ? ` (${formatDateTimeFull(task.lastRunAt, isEn, nowMs)})` : ""}
                  {isEn ? ": " : "："}
                </span>
                <span>{task.lastResultPreview}</span>
              </div>
            )}
            {task.purpose === "self_check" &&
              (task.selfCheckMeta?.pid ||
                task.selfCheckMeta?.logPath ||
                task.selfCheckMeta?.estimatedSeconds) && (
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 border-t border-slate-200/70 pt-1.5 font-mono text-[10.5px] text-slate-500">
                  {task.selfCheckMeta?.pid && (
                    <span>PID {task.selfCheckMeta.pid}</span>
                  )}
                  {task.selfCheckMeta?.estimatedSeconds && (
                    <span>~{task.selfCheckMeta.estimatedSeconds}s</span>
                  )}
                  {task.selfCheckMeta?.logPath && (
                    <span className="truncate">{task.selfCheckMeta.logPath}</span>
                  )}
                </div>
              )}
          </div>
        )}

        <div
          className={`flex min-w-0 items-center justify-between gap-2 text-[10.5px] text-slate-400 ${
            isExpanded && hasDetails ? "mt-2" : "mt-1.5"
          }`}
        >
          <div className="min-w-0 flex-1">
            {taskRoom && !roomDeleted && onJumpToRoom ? (
              <button
                type="button"
                onClick={() => {
                  markTaskViewed(task);
                  onJumpToRoom(task.roomId);
                }}
                title={isEn ? `Open ${targetLabel}` : `跳转到 ${targetLabel}`}
                className="group/jump inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md py-0.5 pr-1 text-slate-500 transition hover:text-slate-900"
              >
                <PersonaAvatar
                  avatar={ownerAvatar}
                  name={ownerName}
                  className="h-3.5 w-3.5 shrink-0 rounded-full"
                  emojiClassName="text-[9px]"
                />
                <span className="truncate">{targetLabel}</span>
                <ArrowUpRight className="h-3 w-3 shrink-0 text-slate-400 transition group-hover/jump:translate-x-0.5 group-hover/jump:-translate-y-0.5 group-hover/jump:text-slate-700" />
              </button>
            ) : (
              <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-slate-500">
                <PersonaAvatar
                  avatar={ownerAvatar}
                  name={ownerName}
                  className="h-3.5 w-3.5 shrink-0 rounded-full"
                  emojiClassName="text-[9px]"
                />
                <span className="truncate">{targetLabel}</span>
                {roomDeleted && (
                  <span className="shrink-0 rounded bg-rose-100/80 px-1 py-0.5 text-[9.5px] font-medium text-rose-700">
                    {isEn ? "Agent deleted" : "原代理已删除"}
                  </span>
                )}
              </span>
            )}
          </div>

          {(task.lastRunAt || task.lastError) && (
            <span className="inline-flex max-w-[48%] shrink-0 items-center gap-1 truncate">
              {task.lastRunStatus === "error" || isError ? (
                <AlertTriangle className="h-3 w-3 shrink-0 text-rose-500" />
              ) : (
                <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />
              )}
              <span className={`truncate ${isError ? "text-rose-600" : ""}`}>
                {task.lastError
                  ? task.lastError
                  : task.lastResultPreview || formatDateTimeFull(task.lastRunAt, isEn, nowMs)}
              </span>
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#fafbfc]">
      {/* Minimal Header: Notify/Execute Switcher + Subtle Actions */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200/75 bg-white px-3.5 py-2">
        <div className="inline-flex rounded-xl bg-slate-100/90 p-0.5 text-[11.5px]">
          <button
            type="button"
            onClick={() => {
              userPickedTabRef.current = true;
              setModeTab("notify");
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              modeTab === "notify"
                ? "bg-white text-slate-900 shadow-2xs"
                : "text-slate-500 hover:text-slate-800"
            }`}
          >
            <Bell className="h-3 w-3" />
            <span>{isEn ? "Notifications" : "定时通知"}</span>
            {indicator.unreadExpiredByMode.notify > 0 ? (
              <span className="h-1.5 w-1.5 rounded-full bg-rose-500" aria-hidden="true" />
            ) : indicator.todayPendingByMode.notify > 0 ? (
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
            ) : null}
            {notifyPendingCount > 0 && (
              <span className="tabular-nums text-[10.5px] text-slate-400">
                {notifyPendingCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              userPickedTabRef.current = true;
              setModeTab("execute");
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              modeTab === "execute"
                ? "bg-white text-slate-900 shadow-2xs"
                : "text-slate-500 hover:text-slate-800"
            }`}
          >
            <Zap className="h-3 w-3" />
            <span>{isEn ? "Executions" : "定时执行"}</span>
            {indicator.unreadExpiredByMode.execute > 0 ? (
              <span className="h-1.5 w-1.5 rounded-full bg-rose-500" aria-hidden="true" />
            ) : indicator.todayPendingByMode.execute > 0 ? (
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
            ) : null}
            {executePendingCount > 0 && (
              <span className="tabular-nums text-[10.5px] text-slate-400">
                {executePendingCount}
              </span>
            )}
          </button>
        </div>

        <div className="flex items-center gap-1">
          {unreadInTab.length > 0 && (
            <button
              type="button"
              onClick={() => void handleMarkAllViewedInTab()}
              disabled={markingAllViewed || loading}
              className="rounded-lg px-2 py-1 text-[11px] font-medium text-rose-600 transition hover:bg-rose-50 disabled:opacity-40"
            >
              {isEn ? "Mark read" : "全部已读"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadTasks()}
            disabled={loading}
            title={isEn ? "Refresh" : "刷新"}
            aria-label={isEn ? "Refresh" : "刷新"}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto px-3.5 py-3 text-xs">
        {actionNotice && (
          <div className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-amber-200/80 bg-amber-50/80 px-3 py-2 text-[11.5px] text-amber-900">
            <span className="min-w-0 flex-1">{actionNotice}</span>
            <button
              type="button"
              onClick={() => setActionNotice(null)}
              aria-label={isEn ? "Dismiss" : "关闭提示"}
              className="rounded p-0.5 opacity-60 transition hover:bg-black/5 hover:opacity-100"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {parsedError && (
          <div
            className={`mb-3 rounded-xl border p-3 ${
              parsedError.isStaleBackend
                ? "border-amber-200 bg-amber-50/80 text-amber-950"
                : "border-rose-200 bg-rose-50/90 text-rose-900"
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0">
                  <div className="text-[12px] font-medium">{parsedError.title}</div>
                  <p className="mt-0.5 text-[11px] leading-relaxed opacity-80">
                    {parsedError.detail}
                  </p>
                  <button
                    type="button"
                    onClick={() => void loadTasks()}
                    disabled={loading}
                    className="mt-2 inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-slate-800"
                  >
                    <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
                    <span>{isEn ? "Retry" : "重试"}</span>
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                aria-label={isEn ? "Dismiss" : "关闭提示"}
                className="rounded-md p-1 opacity-60 transition hover:bg-black/5 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {visibleTasks.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-12 text-center">
            {modeTab === "notify" ? (
              <Bell className="h-5 w-5 text-slate-300" />
            ) : (
              <Zap className="h-5 w-5 text-slate-300" />
            )}
            <p className="text-xs font-medium text-slate-500">
              {modeTab === "notify"
                ? isEn
                  ? "No scheduled notifications"
                  : "暂无定时通知"
                : isEn
                  ? "No scheduled executions"
                  : "暂无定时执行"}
            </p>
            <p className="max-w-[240px] text-[11px] leading-relaxed text-slate-400">
              {modeTab === "notify"
                ? isEn
                  ? "Tell any partner in chat, e.g. \"Remind me tomorrow at 9am...\""
                  : "在任意对话中说「明天上午9点提醒我…」即可自动创建"
                : isEn
                  ? "Ask any partner in chat, e.g. \"Check emails every morning at 10am\""
                  : "在任意对话中对搭档说「每天10点帮我巡检…」即可自动创建"}
            </p>
          </div>
        ) : (
          <div className="min-w-0 space-y-2.5">
            {pendingOrErrorTasks.length > 0 && (
              <div className="min-w-0 space-y-1.5">
                {pendingOrErrorTasks.map(renderTaskCard)}
              </div>
            )}

            {completedTasks.length > 0 && (
              <div className="min-w-0 space-y-1.5">
                <div className="flex items-center justify-between gap-2 px-0.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => setCompletedExpanded((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-400 transition hover:text-slate-600"
                  >
                    {completedExpanded ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronUp className="h-3 w-3" />
                    )}
                    <span>
                      {isEn
                        ? `Completed (${completedTasks.length})`
                        : `已完成记录 (${completedTasks.length})`}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={clearingCompleted || loading}
                    onClick={() => void handleClearCompleted()}
                    className="rounded-md px-1.5 py-0.5 text-[11px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
                  >
                    {clearingCompleted
                      ? isEn
                        ? "Clearing..."
                        : "清理中..."
                      : isEn
                        ? "Clear completed"
                        : "清空已完成"}
                  </button>
                </div>
                {completedExpanded && (
                  <div className="min-w-0 space-y-1.5">
                    {completedTasks.map(renderTaskCard)}
                  </div>
                )}
              </div>
            )}

            {filteredTasks.length > MAX_VISIBLE_TASKS && (
              <p className="pt-1 text-center text-[11px] text-slate-400">
                {isEn
                  ? `Showing nearest ${MAX_VISIBLE_TASKS} of ${filteredTasks.length}`
                  : `仅显示最近 ${MAX_VISIBLE_TASKS} 条（共 ${filteredTasks.length} 条）`}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
