import type { ScheduledTask, TrafficLightSnapshot } from "../../api";

const MS_PER_DAY = 86_400_000;
export const PROGRAMMATIC_WAIT_MAX_SPAN_MS = 5 * 60 * 60 * 1000;

/**
 * Classifies whether a scheduled task is a short-lived programmatic continuity wait
 * (explicit `self_check`, or AI-created one-shot `execute` task within 5 hours)
 * vs an independent long-term / user-facing scheduled task or reminder.
 */
export function isProgrammaticWaitTask(
  task: Pick<
    ScheduledTask,
    "purpose" | "kind" | "mode" | "createdBy" | "runAt" | "nextRunAt" | "createdAt"
  >,
): boolean {
  if (task.purpose === "self_check") return true;
  if (task.kind !== "once") return false;
  if (task.mode !== "execute") return false;
  if (task.createdBy !== "ai") return false;
  const targetIso = task.runAt || task.nextRunAt;
  if (!targetIso || !task.createdAt) return false;
  const targetMs = Date.parse(targetIso);
  const createdMs = Date.parse(task.createdAt);
  if (!Number.isFinite(targetMs) || !Number.isFinite(createdMs)) return false;
  return targetMs - createdMs <= PROGRAMMATIC_WAIT_MAX_SPAN_MS;
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function endOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}

export function filterVisibleScheduledTasks(tasks: ScheduledTask[]): ScheduledTask[] {
  return tasks.filter(
    (t) => !(isProgrammaticWaitTask(t) && t.status === "completed"),
  );
}

export function getTaskPrimaryTimestamp(task: ScheduledTask): number {
  const iso =
    task.status === "completed" || task.status === "error"
      ? task.lastRunAt || task.runAt || task.updatedAt || task.createdAt
      : task.nextRunAt || task.runAt || task.createdAt;
  const ts = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * Orders schedules cleanly for the right-pane viewer:
 * 0. Error tasks + Today's pending / overdue active schedules (errors/overdue first, then soonest)
 * 1. Future active/paused schedules from tomorrow onward (soonest first)
 * 2. Completed notifications/executions (newest first — clean history section)
 */
export function sortScheduledTasks(
  tasks: ScheduledTask[],
  nowMs = Date.now(),
): ScheduledTask[] {
  const todayEndMs = endOfLocalDay(nowMs);
  const tierOf = (t: ScheduledTask): number => {
    if (t.status === "completed") return 2;
    if (t.status === "error" || (t.status === "active" && t.lastRunStatus === "error")) return 0;
    const ts = getTaskPrimaryTimestamp(t);
    return t.status === "active" && ts > 0 && ts <= todayEndMs ? 0 : 1;
  };
  return [...tasks].sort((a, b) => {
    const taTier = tierOf(a);
    const tbTier = tierOf(b);
    if (taTier !== tbTier) return taTier - tbTier;
    const ta = getTaskPrimaryTimestamp(a);
    const tb = getTaskPrimaryTimestamp(b);
    return taTier === 2 ? tb - ta : ta - tb;
  });
}

export function computeElapsedCalendarDays(
  iso: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  return Math.round((startOfLocalDay(nowMs) - startOfLocalDay(ts)) / MS_PER_DAY);
}

export function formatDateTimeFull(
  iso: string | null | undefined,
  isEn: boolean,
  nowMs = Date.now(),
): string {
  if (!iso) return isEn ? "None" : "无";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayDiff = Math.round((startOfLocalDay(nowMs) - startOfLocalDay(ts)) / MS_PER_DAY);
  if (dayDiff === 0) return isEn ? `Today ${hm}` : `今天 ${hm}`;
  if (dayDiff === 1) return isEn ? `Yesterday ${hm}` : `昨天 ${hm}`;
  if (dayDiff === -1) return isEn ? `Tomorrow ${hm}` : `明天 ${hm}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return sameYear
    ? isEn
      ? `${md} ${hm}`
      : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
    : isEn
      ? `${d.getFullYear()}/${md} ${hm}`
      : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export function formatElapsedDayBadge(
  task: ScheduledTask,
  nowMs: number,
  isEn: boolean,
): { label: string; tone: "today" | "expired" } | null {
  // Completed or intentionally paused tasks are never "expired"
  if (task.status === "completed" || task.status === "paused") {
    return null;
  }

  if (task.status === "error" || (task.status === "active" && task.lastRunStatus === "error")) {
    const refIso = task.lastRunAt || task.runAt || task.nextRunAt || task.updatedAt;
    const diff = computeElapsedCalendarDays(refIso, nowMs);
    if (diff === null || diff < 0) return null;
    if (diff === 0) {
      return { label: isEn ? "Failed today" : "今日异常", tone: "today" };
    }
    return {
      label: isEn ? `Failed ${diff}d ago` : `${diff} 天前异常`,
      tone: "expired",
    };
  }

  if (task.status === "active") {
    const candidate = task.nextRunAt || task.runAt;
    const candidateMs = candidate ? Date.parse(candidate) : NaN;
    if (!Number.isFinite(candidateMs) || candidateMs >= nowMs - 60_000) return null;
    const diff = computeElapsedCalendarDays(candidate, nowMs);
    if (diff === null || diff < 0) return null;
    if (diff === 0) {
      return { label: isEn ? "Due" : "已到点", tone: "today" };
    }
    return {
      label: isEn ? `Overdue ${diff}d` : `已超期 ${diff} 天`,
      tone: "expired",
    };
  }

  return null;
}

export function getTaskStatusBadge(
  task: ScheduledTask,
  nowMs: number,
  isEn: boolean,
): { label: string; variant: "completed" | "error" | "paused" } | null {
  if (task.status === "completed") {
    return {
      label:
        task.mode === "notify"
          ? isEn
            ? "Notified"
            : "已通知"
          : isEn
            ? "Executed"
            : "已执行",
      variant: "completed",
    };
  }
  if (task.status === "error" || (task.status === "active" && task.lastRunStatus === "error")) {
    return {
      label:
        task.mode === "notify"
          ? isEn
            ? "Not delivered"
            : "未通知到"
          : isEn
            ? "Failed"
            : "执行异常",
      variant: "error",
    };
  }
  if (task.status === "paused") {
    return {
      label: isEn ? "Paused" : "已暂停",
      variant: "paused",
    };
  }
  if (
    task.status === "active" &&
    task.runCount > 0 &&
    task.lastRunAt &&
    computeElapsedCalendarDays(task.lastRunAt, nowMs) === 0
  ) {
    return {
      label:
        task.mode === "notify"
          ? isEn
            ? "Notified today"
            : "今日已通知"
          : isEn
            ? "Executed today"
            : "今日已执行",
      variant: "completed",
    };
  }
  return null;
}

export interface ScheduleIndicatorState {
  dotTone: "expired_unread" | "today" | null;
  unreadExpiredCount: number;
  unreadTodayCount: number;
  todayPendingCount: number;
  todayCount: number;
  activeCount: number;
  completedCount: number;
  errorCount: number;
  unreadExpiredByMode: { notify: number; execute: number };
  unreadTodayByMode: { notify: number; execute: number };
  todayPendingByMode: { notify: number; execute: number };
}

export function isScheduledTaskViewed(task: ScheduledTask): boolean {
  if (!task.viewedAt) return false;
  const viewedMs = Date.parse(task.viewedAt);
  if (!Number.isFinite(viewedMs)) return false;
  if (task.lastRunAt) {
    const lastRunMs = Date.parse(task.lastRunAt);
    if (Number.isFinite(lastRunMs) && lastRunMs > viewedMs) {
      return false;
    }
  }
  return true;
}

export function getTaskUnreadTone(
  task: ScheduledTask,
  nowMs = Date.now(),
): "expired" | "today" | null {
  // Completed or intentionally paused tasks never carry an alarm unread dot
  if (task.status === "completed" || task.status === "paused") {
    return null;
  }

  // Failed tasks (fatal error or active recurring task whose last run errored) need attention until viewed
  if (task.status === "error" || (task.status === "active" && task.lastRunStatus === "error")) {
    return isScheduledTaskViewed(task) ? null : "expired";
  }

  // Overdue active non-programmatic tasks from a previous calendar day need attention until viewed or executed
  if (task.status === "active" && !isProgrammaticWaitTask(task) && task.nextRunAt) {
    const diff = computeElapsedCalendarDays(task.nextRunAt, nowMs);
    if (diff !== null && diff >= 1) {
      return isScheduledTaskViewed(task) ? null : "expired";
    }
  }

  return null;
}

export function computeScheduleIndicator(
  tasks: ScheduledTask[],
  nowMs = Date.now(),
): ScheduleIndicatorState {
  const visible = filterVisibleScheduledTasks(tasks);
  let activeCount = 0;
  let completedCount = 0;
  let errorCount = 0;
  let todayPendingCount = 0;
  let unreadTodayCount = 0;
  let unreadExpiredCount = 0;
  const unreadExpiredByMode = { notify: 0, execute: 0 };
  const unreadTodayByMode = { notify: 0, execute: 0 };
  const todayPendingByMode = { notify: 0, execute: 0 };

  for (const task of visible) {
    const modeKey = task.mode === "notify" ? "notify" : "execute";
    if (task.status === "completed") {
      completedCount += 1;
    }
    if (task.status === "error" || (task.status === "active" && task.lastRunStatus === "error")) {
      errorCount += 1;
    }
    if (task.status === "active" && !isProgrammaticWaitTask(task)) {
      activeCount += 1;
      const nextDiff = computeElapsedCalendarDays(task.nextRunAt, nowMs);
      if (nextDiff === 0 && task.lastRunStatus !== "error") {
        todayPendingCount += 1;
        todayPendingByMode[modeKey] += 1;
      }
    }

    const unreadTone = getTaskUnreadTone(task, nowMs);
    if (unreadTone === "expired") {
      unreadExpiredCount += 1;
      unreadExpiredByMode[modeKey] += 1;
    } else if (unreadTone === "today") {
      unreadTodayCount += 1;
      unreadTodayByMode[modeKey] += 1;
    }
  }

  const todayCount = todayPendingCount + unreadTodayCount;
  const dotTone: ScheduleIndicatorState["dotTone"] =
    unreadExpiredCount > 0
      ? "expired_unread"
      : todayCount > 0
        ? "today"
        : null;

  return {
    dotTone,
    unreadExpiredCount,
    unreadTodayCount,
    todayPendingCount,
    todayCount,
    activeCount,
    completedCount,
    errorCount,
    unreadExpiredByMode,
    unreadTodayByMode,
    todayPendingByMode,
  };
}

export interface RoomWaitingScheduleSummary {
  taskId: string;
  roomId: string;
  title: string;
  mode: ScheduledTask["mode"];
  purpose?: ScheduledTask["purpose"];
  nextRunAt: string;
  nextRunAtMs: number;
  count: number;
  pid?: number;
  jobStartedAtMs?: number;
  waitForResource?: "heavy" | "scan";
  createdAtMs?: number;
}

export interface RoomResourceActivity {
  kind: "background_running" | "resource_queued" | "waiting_schedule";
  roomId: string;
  title: string;
  count: number;
  taskId?: string;
  nextRunAtMs?: number;
  startedAtMs?: number;
  pid?: number;
  resourceKind?: "heavy" | "scan";
  queuePosition?: number;
  blockerNames?: string[];
}

/**
 * Computes the nearest active programmatic continuity wait timer (`isProgrammaticWaitTask`)
 * per room so Sidebar & ChatStage header display a live "正在等待" + countdown capsule ONLY
 * for short-term AI self-waits / self-checks (never for recurring cron/interval, notify, or >5h tasks).
 * Active sub-rooms (`parentGroupId`) also project their earliest pending timer onto the parent group.
 */
export function computeWaitingScheduleByRoom(
  tasks: ScheduledTask[],
  rooms?: ReadonlyArray<{
    id: string;
    kind?: string;
    parentGroupId?: string;
    archived?: boolean;
  }>,
): Record<string, RoomWaitingScheduleSummary> {
  const roomById = rooms ? new Map(rooms.map((r) => [r.id, r])) : null;
  const activeParentIds = rooms
    ? new Set(rooms.filter((r) => !r.archived).map((r) => r.id))
    : null;

  const byRoom: Record<string, RoomWaitingScheduleSummary> = {};

  const upsert = (targetRoomId: string, task: ScheduledTask, nextRunAtMs: number) => {
    const jobStartedParsed = task.selfCheckMeta?.jobStartedAt
      ? Date.parse(task.selfCheckMeta.jobStartedAt)
      : NaN;
    const createdParsed = task.createdAt ? Date.parse(task.createdAt) : NaN;
    const jobStartedAtMs = Number.isFinite(jobStartedParsed)
      ? jobStartedParsed
      : Number.isFinite(createdParsed)
        ? createdParsed
        : undefined;
    const createdAtMs = Number.isFinite(createdParsed) ? createdParsed : nextRunAtMs;
    const existing = byRoom[targetRoomId];
    if (!existing) {
      byRoom[targetRoomId] = {
        taskId: task.id,
        roomId: task.roomId,
        title: task.title,
        mode: task.mode,
        purpose: task.purpose,
        nextRunAt: task.nextRunAt!,
        nextRunAtMs,
        count: 1,
        pid: task.selfCheckMeta?.pid,
        jobStartedAtMs,
        waitForResource: task.selfCheckMeta?.waitForResource,
        createdAtMs,
      };
      return;
    }
    existing.count += 1;
    if (nextRunAtMs < existing.nextRunAtMs) {
      existing.taskId = task.id;
      existing.roomId = task.roomId;
      existing.title = task.title;
      existing.mode = task.mode;
      existing.purpose = task.purpose;
      existing.nextRunAt = task.nextRunAt!;
      existing.nextRunAtMs = nextRunAtMs;
      existing.pid = task.selfCheckMeta?.pid;
      existing.jobStartedAtMs = jobStartedAtMs;
      existing.waitForResource = task.selfCheckMeta?.waitForResource;
      existing.createdAtMs = createdAtMs;
    }
  };

  for (const task of tasks) {
    if (task.status !== "active") continue;
    if (!isProgrammaticWaitTask(task)) continue;
    if (!task.nextRunAt) continue;
    const nextRunAtMs = Date.parse(task.nextRunAt);
    if (!Number.isFinite(nextRunAtMs)) continue;

    upsert(task.roomId, task, nextRunAtMs);

    if (roomById && activeParentIds) {
      const sourceRoom = roomById.get(task.roomId);
      if (
        sourceRoom?.kind === "direct" &&
        sourceRoom.parentGroupId &&
        activeParentIds.has(sourceRoom.parentGroupId)
      ) {
        upsert(sourceRoom.parentGroupId, task, nextRunAtMs);
      }
    }
  }

  return byRoom;
}

/**
 * Formats an elapsed duration stopwatch (`MM:SS` or `H:MM:SS`) for live background tasks.
 */
export function formatElapsedStopwatch(startedAtMs: number, nowMs: number): string {
  if (!Number.isFinite(startedAtMs)) return "00:00";
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (elapsedSec < 3600) {
    const mins = Math.floor(elapsedSec / 60);
    const secs = elapsedSec % 60;
    return `${pad2(mins)}:${pad2(secs)}`;
  }
  const hrs = Math.floor(elapsedSec / 3600);
  const mins = Math.floor((elapsedSec % 3600) / 60);
  const secs = elapsedSec % 60;
  return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
}

/**
 * Unifies active `self_check` schedules and live `trafficLight` holders/waiters into
 * per-room activity states (`background_running` / `resource_queued` / `waiting_schedule`)
 * so the user can always tell whether an AI partner is actively running in background vs queued.
 */
export function computeRoomResourceActivityByRoom(
  waitingScheduleByRoom: Record<string, RoomWaitingScheduleSummary>,
  trafficLight: TrafficLightSnapshot | null | undefined,
  rooms?: ReadonlyArray<{
    id: string;
    name?: string;
    kind?: string;
    parentGroupId?: string;
    archived?: boolean;
  }>,
): Record<string, RoomResourceActivity> {
  const result: Record<string, RoomResourceActivity> = {};
  const roomById = rooms ? new Map(rooms.map((r) => [r.id, r])) : null;
  const activeParentIds = rooms
    ? new Set(rooms.filter((r) => !r.archived).map((r) => r.id))
    : null;

  const projectToParentGroup = (sourceRoomId: string, item: RoomResourceActivity) => {
    if (!roomById || !activeParentIds) return;
    const src = roomById.get(sourceRoomId);
    if (src?.kind === "direct" && src.parentGroupId && activeParentIds.has(src.parentGroupId)) {
      const gid = src.parentGroupId;
      const existing = result[gid];
      const rank = (k: RoomResourceActivity["kind"]) =>
        k === "background_running" ? 3 : k === "resource_queued" ? 2 : 1;
      if (!existing || rank(item.kind) > rank(existing.kind)) {
        result[gid] = { ...item };
      }
    }
  };

  const holders = trafficLight?.holders || [];
  const waiters = trafficLight?.waiters || [];

  const getBlockerNames = (kind: "heavy" | "scan"): string[] => {
    const names: string[] = [];
    for (const h of holders) {
      if (h.kind !== kind) continue;
      const roomName = h.roomId ? roomById?.get(h.roomId)?.name : undefined;
      const label = h.ownerName || roomName || h.label;
      if (label && !names.includes(label)) names.push(label);
    }
    return names;
  };

  // Compute queue positions across both in-process waiters and scheduled `waitForResource` tasks
  const queuedEntriesByKind: Record<"heavy" | "scan", Array<{ roomId: string; ts: number }>> = {
    heavy: [],
    scan: [],
  };
  for (const w of waiters) {
    if (!w.roomId) continue;
    const ts = Date.parse(w.enqueuedAt) || 0;
    queuedEntriesByKind[w.kind].push({ roomId: w.roomId, ts });
  }
  for (const summary of Object.values(waitingScheduleByRoom)) {
    if (!summary.waitForResource) continue;
    if (queuedEntriesByKind[summary.waitForResource].some((e) => e.roomId === summary.roomId)) continue;
    queuedEntriesByKind[summary.waitForResource].push({
      roomId: summary.roomId,
      ts: summary.createdAtMs ?? summary.nextRunAtMs,
    });
  }
  queuedEntriesByKind.heavy.sort((a, b) => a.ts - b.ts);
  queuedEntriesByKind.scan.sort((a, b) => a.ts - b.ts);

  // 1. Detached OS background jobs (`trafficLight.holders`) take highest precedence
  for (const h of holders) {
    if (h.source !== "detached" || !h.roomId || h.roomId === "detached") continue;
    const sched = waitingScheduleByRoom[h.roomId];
    const startedAtMs = Date.parse(h.startedAt);
    const activity: RoomResourceActivity = {
      kind: "background_running",
      roomId: h.roomId,
      title: sched?.title || h.label,
      count: sched?.count || 1,
      taskId: sched?.taskId,
      nextRunAtMs: sched?.nextRunAtMs,
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : sched?.jobStartedAtMs,
      pid: h.pid ?? sched?.pid,
      resourceKind: h.kind,
    };
    result[h.roomId] = activity;
    projectToParentGroup(h.roomId, activity);
  }

  // 2. Waiting schedules (`self_check` / programmatic wait)
  for (const [roomId, sched] of Object.entries(waitingScheduleByRoom)) {
    if (result[roomId]) continue;
    if (sched.waitForResource) {
      const idx = queuedEntriesByKind[sched.waitForResource].findIndex((e) => e.roomId === sched.roomId);
      const activity: RoomResourceActivity = {
        kind: "resource_queued",
        roomId: sched.roomId,
        title: sched.title,
        count: sched.count,
        taskId: sched.taskId,
        nextRunAtMs: sched.nextRunAtMs,
        startedAtMs: sched.jobStartedAtMs,
        resourceKind: sched.waitForResource,
        queuePosition: idx >= 0 ? idx + 1 : 1,
        blockerNames: getBlockerNames(sched.waitForResource),
      };
      result[roomId] = activity;
      projectToParentGroup(roomId, activity);
      continue;
    }

    if (sched.pid) {
      const matchingHolder = holders.find((h) => h.pid === sched.pid);
      const holderStart = matchingHolder ? Date.parse(matchingHolder.startedAt) : NaN;
      const activity: RoomResourceActivity = {
        kind: "background_running",
        roomId: sched.roomId,
        title: sched.title,
        count: sched.count,
        taskId: sched.taskId,
        nextRunAtMs: sched.nextRunAtMs,
        startedAtMs: Number.isFinite(holderStart) ? holderStart : sched.jobStartedAtMs,
        pid: sched.pid,
        resourceKind: matchingHolder?.kind,
      };
      result[roomId] = activity;
      projectToParentGroup(roomId, activity);
      continue;
    }

    const activity: RoomResourceActivity = {
      kind: "waiting_schedule",
      roomId: sched.roomId,
      title: sched.title,
      count: sched.count,
      taskId: sched.taskId,
      nextRunAtMs: sched.nextRunAtMs,
      startedAtMs: sched.jobStartedAtMs,
    };
    result[roomId] = activity;
  }

  // 3. In-process waiters from `trafficLight.waiters` (e.g. during active 20s acquire queue)
  for (const w of waiters) {
    if (!w.roomId || result[w.roomId]?.kind === "background_running") continue;
    const idx = queuedEntriesByKind[w.kind].findIndex((e) => e.roomId === w.roomId);
    const enqueuedMs = Date.parse(w.enqueuedAt);
    const sched = waitingScheduleByRoom[w.roomId];
    const activity: RoomResourceActivity = {
      kind: "resource_queued",
      roomId: w.roomId,
      title: w.label,
      count: sched?.count || 1,
      taskId: sched?.taskId,
      nextRunAtMs: sched?.nextRunAtMs,
      startedAtMs: Number.isFinite(enqueuedMs) ? enqueuedMs : undefined,
      resourceKind: w.kind,
      queuePosition: idx >= 0 ? idx + 1 : 1,
      blockerNames: getBlockerNames(w.kind),
    };
    result[w.roomId] = activity;
    projectToParentGroup(w.roomId, activity);
  }

  return result;
}

/**
 * Compact tabular countdown label for sidebar & chat header pills:
 * - <= 0s: "即将" / "Due"
 * - < 1h: "MM:SS" (e.g. "01:42")
 * - < 24h: "H:MM:SS" (e.g. "1:05:12")
 * - >= 24h: "Nd Nh" / "N天N时"
 */
export function formatCountdownCapsule(
  targetMs: number,
  nowMs: number,
  isEn: boolean,
): string {
  if (!Number.isFinite(targetMs)) return "";
  const rawDiffMs = targetMs - nowMs;
  if (rawDiffMs <= 0) return isEn ? "Due" : "即将";
  const diffSec = Math.ceil(rawDiffMs / 1000);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    const secs = diffSec % 60;
    return `${pad2(mins)}:${pad2(secs)}`;
  }
  if (diffSec < 86_400) {
    const hrs = Math.floor(diffSec / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    const secs = diffSec % 60;
    return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
  }
  const days = Math.floor(diffSec / 86_400);
  const remHrs = Math.floor((diffSec % 86_400) / 3600);
  return remHrs > 0
    ? isEn
      ? `${days}d ${remHrs}h`
      : `${days}天${remHrs}时`
    : isEn
      ? `${days}d`
      : `${days}天`;
}
