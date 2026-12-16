import type { FixedRouteRule } from "@chat-sop/harness-auth";
import type {
  ScheduledTask,
  ScheduledTaskKind,
  ScheduledTaskMode,
  ScheduledTaskPurpose,
  SopKernel,
} from "@chat-sop/sop-kernel";
import {
  advanceRouteChain,
  canRead,
  canWake,
  readActiveRouteChain,
  tierOf,
  tierOfRoom,
} from "./room-access.js";

export interface TedcubScheduleParams {
  action?: string;
  taskId?: string;
  title?: string;
  mode?: string;
  purpose?: string;
  prompt?: string;
  kind?: string;
  delaySeconds?: number;
  runAt?: string;
  intervalSeconds?: number;
  cronExpr?: string;
  maxRuns?: number;
  roomId?: string;
  personaId?: string;
  allRooms?: boolean;
  pid?: number;
  logPath?: string;
  attempt?: number;
  maxAttempts?: number;
  estimatedSeconds?: number;
  jobStartedAt?: string;
  waitForResource?: string;
}

function formatTaskLine(task: ScheduledTask): string {
  const modeLabel =
    task.purpose === "self_check"
      ? `self_check/后台复查 #${task.selfCheckMeta?.attempt ?? 1}/${task.selfCheckMeta?.maxAttempts ?? 24}${task.selfCheckMeta?.waitForResource ? ` [wait=${task.selfCheckMeta.waitForResource}]` : ""}`
      : task.mode === "notify"
        ? "notify/提醒"
        : "execute/执行";
  const ownerLabel = task.personaName ? `@${task.personaName}` : task.personaId || "-";
  const kindLabel =
    task.kind === "once"
      ? `once @ ${task.runAt || task.nextRunAt || "-"}`
      : task.kind === "interval"
        ? `every ${task.intervalSeconds ?? 0}s`
        : `cron "${task.cronExpr || ""}"`;
  const nextLabel = task.nextRunAt ? `next=${task.nextRunAt}` : "next=none";
  const metaParts: string[] = [];
  if (task.selfCheckMeta?.pid) metaParts.push(`pid=${task.selfCheckMeta.pid}`);
  if (task.selfCheckMeta?.logPath) metaParts.push(`log=${task.selfCheckMeta.logPath}`);
  const metaSuffix = metaParts.length > 0 ? ` | ${metaParts.join(" | ")}` : "";
  return `- [${task.status} | ${modeLabel}] ${task.id} | "${task.title}" | owner=${ownerLabel} | room=${task.roomName} (${task.roomId}) | ${kindLabel} | ${nextLabel} | runs=${task.runCount}${metaSuffix}`;
}

export interface TedcubScheduleOptions {
  fixedRoutes?: FixedRouteRule[];
  routeChain?: string[];
  maxHops?: number;
}

export function executeTedcubScheduleTool(
  kernel: SopKernel,
  defaultRoomId: string | undefined,
  params: TedcubScheduleParams,
  defaultPersonaId?: string,
  options?: TedcubScheduleOptions,
): { ok: boolean; text: string; data?: Record<string, unknown> } {
  const action = String(params.action || "list").trim().toLowerCase();
  // The acting room is the MCP/tool identity (never AI-supplied); no silent fallback to "the first room" (F12).
  const actorRoomId = (defaultRoomId && defaultRoomId.trim()) || undefined;
  const targetRoomId =
    (typeof params.roomId === "string" && params.roomId.trim()) || actorRoomId || "";
  const incomingRouteChain = options?.routeChain ?? readActiveRouteChain(kernel, actorRoomId);
  const wakeOptions = {
    fixedRoutes: options?.fixedRoutes,
    routeChain: incomingRouteChain,
    maxHops: options?.maxHops,
  };

  // Cross-room gate (F2/F11): only a manager may point a schedule at another room; everyone may always target self.
  const deny = (reason: string) => ({ ok: false as const, text: reason });
  let crossRoomWakeFixedRoute = false;
  if (
    (action === "create" || action === "update") &&
    typeof params.roomId === "string" &&
    params.roomId.trim() &&
    params.roomId.trim() !== actorRoomId
  ) {
    const wake = canWake(kernel, actorRoomId, params.roomId.trim(), wakeOptions);
    if (!wake.ok) return deny(wake.reason || "无权为其他房间设置定时任务。");
    crossRoomWakeFixedRoute = Boolean(wake.viaFixedRoute);
  }
  if (["pause", "resume", "update", "delete"].includes(action)) {
    const owned = params.taskId ? kernel.getScheduledTask(String(params.taskId).trim()) : null;
    if (owned && owned.roomId !== actorRoomId) {
      const wake = canWake(kernel, actorRoomId, owned.roomId, wakeOptions);
      if (!wake.ok) return deny(wake.reason || "该定时任务不属于本房间，无权操作。");
    }
  }
  const isCrossRoom = Boolean(targetRoomId && actorRoomId && targetRoomId !== actorRoomId);
  const targetPersonaId =
    (typeof params.personaId === "string" && params.personaId.trim()) ||
    (!isCrossRoom && defaultPersonaId && defaultPersonaId.trim()) ||
    undefined;

  if (action === "list") {
    if (targetRoomId && targetRoomId !== actorRoomId && !canRead(kernel, actorRoomId, targetRoomId)) {
      return deny("无权查看其他房间的定时任务（需老板 @ 授权）。");
    }
    const wantAll = Boolean(params.allRooms) && tierOf(kernel, actorRoomId) !== "user";
    const tasks = kernel.listScheduledTasks(
      wantAll ? undefined : targetRoomId ? { roomId: targetRoomId } : undefined,
    );
    if (tasks.length === 0) {
      return {
        ok: true,
        text: params.allRooms ? "当前没有任何定时任务。" : "当前会话暂无定时任务。",
        data: { tasks: [] },
      };
    }
    return {
      ok: true,
      text: tasks.map(formatTaskLine).join("\n"),
      data: { count: tasks.length, tasks },
    };
  }

  if (action === "create") {
    if (!targetRoomId) {
      return { ok: false, text: "未找到可用会话 roomId，无法创建定时任务。" };
    }
    const prompt = String(params.prompt || "").trim();
    if (!prompt) {
      return { ok: false, text: "create 需要提供 prompt（提醒内容或到点执行的指令）。" };
    }
    const purpose: ScheduledTaskPurpose =
      params.purpose === "self_check" ? "self_check" : "user_task";
    const inferredKind: ScheduledTaskKind =
      purpose === "self_check"
        ? "once"
        : params.kind === "cron" || params.kind === "interval" || params.kind === "once"
          ? params.kind
          : params.cronExpr?.trim()
            ? "cron"
            : typeof params.intervalSeconds === "number"
              ? "interval"
              : "once";
    const resolvedMode: ScheduledTaskMode =
      purpose === "self_check" ? "execute" : params.mode === "notify" ? "notify" : "execute";

    const attempt =
      typeof params.attempt === "number" && Number.isFinite(params.attempt) && params.attempt >= 1
        ? Math.round(params.attempt)
        : 1;
    const maxAttempts =
      typeof params.maxAttempts === "number" &&
      Number.isFinite(params.maxAttempts) &&
      params.maxAttempts >= 1
        ? Math.min(48, Math.round(params.maxAttempts))
        : 24;

    if (purpose === "self_check" && attempt > maxAttempts) {
      return {
        ok: false,
        text: `已达到连续自动复查上限（${attempt}/${maxAttempts} 次），请停止继续自动定时，直接向用户汇报当前后台任务状态与日志路径。`,
      };
    }

    const rawDelay =
      typeof params.delaySeconds === "number" && Number.isFinite(params.delaySeconds)
        ? params.delaySeconds
        : undefined;
    const delaySeconds =
      purpose === "self_check" && rawDelay !== undefined
        ? Math.min(3600, Math.max(15, Math.round(rawDelay)))
        : rawDelay;

    const waitForResource =
      params.waitForResource === "heavy" || params.waitForResource === "scan"
        ? params.waitForResource
        : undefined;

    const targetRoom = kernel.getRoom(targetRoomId);
    const isFixedRouteTarget =
      isCrossRoom &&
      (crossRoomWakeFixedRoute || Boolean(targetRoom && tierOfRoom(targetRoom) !== "user"));
    const actorRoom = actorRoomId ? kernel.getRoom(actorRoomId) : null;
    const actorPersonaName =
      actorRoom?.personas.find((p) => p.id === actorRoom.activePersonaId)?.name ||
      actorRoom?.personas[0]?.name ||
      actorRoom?.name;
    const nextRoute =
      isFixedRouteTarget && actorRoomId
        ? advanceRouteChain(incomingRouteChain, actorRoomId, targetRoomId)
        : undefined;
    const selfCheckRouteChain =
      !isCrossRoom && purpose === "self_check" && incomingRouteChain.length > 0
        ? incomingRouteChain
        : undefined;

    const task = kernel.createScheduledTask({
      title: typeof params.title === "string" ? params.title : undefined,
      mode: resolvedMode,
      purpose,
      selfCheckMeta:
        purpose === "self_check"
          ? {
              pid:
                typeof params.pid === "number" && Number.isInteger(params.pid) && params.pid > 0
                  ? params.pid
                  : undefined,
              logPath: typeof params.logPath === "string" ? params.logPath : undefined,
              attempt,
              maxAttempts,
              estimatedSeconds:
                typeof params.estimatedSeconds === "number" &&
                Number.isFinite(params.estimatedSeconds) &&
                params.estimatedSeconds > 0
                  ? Math.round(params.estimatedSeconds)
                  : undefined,
              jobStartedAt: typeof params.jobStartedAt === "string" ? params.jobStartedAt : undefined,
              ...(waitForResource ? { waitForResource } : {}),
            }
          : undefined,
      roomId: targetRoomId,
      personaId: targetPersonaId,
      prompt,
      kind: inferredKind,
      runAt: typeof params.runAt === "string" ? params.runAt : undefined,
      delaySeconds,
      intervalSeconds:
        typeof params.intervalSeconds === "number" && Number.isFinite(params.intervalSeconds)
          ? params.intervalSeconds
          : undefined,
      cronExpr: typeof params.cronExpr === "string" ? params.cronExpr : undefined,
      maxRuns:
        typeof params.maxRuns === "number" && Number.isFinite(params.maxRuns)
          ? params.maxRuns
          : undefined,
      createdBy: "ai",
      ...(isFixedRouteTarget && actorRoomId
        ? {
            fixedRoute: true,
            fromRoomId: actorRoomId,
            fromPersonaName: actorPersonaName,
            routeChain: nextRoute?.routeChain,
            routeHop: nextRoute?.routeHop,
          }
        : selfCheckRouteChain
          ? {
              routeChain: selfCheckRouteChain,
              routeHop: Math.max(1, selfCheckRouteChain.length - 1),
            }
          : {}),
    });
    return {
      ok: true,
      text:
        purpose === "self_check"
          ? waitForResource
            ? `已登记宿主机算力排队（等待 ${waitForResource} 槽位空闲即刻自动唤醒，兜底复查 ${delaySeconds ?? "-"}s，请简短告知用户正在排队后结束本轮）：\n${formatTaskLine(task)}`
            : `已设置后台任务复查定时（请简洁告知用户后立即结束本轮等待唤醒）：\n${formatTaskLine(task)}`
          : `已创建定时任务：\n${formatTaskLine(task)}`,
      data: { task },
    };
  }

  const taskId = String(params.taskId || "").trim();
  if (!taskId) {
    return { ok: false, text: `${action} 操作必须提供 taskId（可先用 action="list" 查询）。` };
  }

  if (action === "pause") {
    const task = kernel.updateScheduledTask(taskId, { status: "paused" });
    return { ok: true, text: `已暂停定时任务：\n${formatTaskLine(task)}`, data: { task } };
  }

  if (action === "resume") {
    const task = kernel.updateScheduledTask(taskId, { status: "active" });
    return { ok: true, text: `已恢复定时任务：\n${formatTaskLine(task)}`, data: { task } };
  }

  if (action === "update") {
    const updatedTargetId = typeof params.roomId === "string" ? params.roomId.trim() : "";
    const updatedTargetRoom = updatedTargetId ? kernel.getRoom(updatedTargetId) : null;
    const isUpdatedFixedRoute =
      Boolean(updatedTargetId && actorRoomId && updatedTargetId !== actorRoomId) &&
      (crossRoomWakeFixedRoute ||
        Boolean(updatedTargetRoom && tierOfRoom(updatedTargetRoom) !== "user"));
    const updatedRoute =
      isUpdatedFixedRoute && actorRoomId
        ? advanceRouteChain(incomingRouteChain, actorRoomId, updatedTargetId)
        : undefined;
    const actorRoom = actorRoomId ? kernel.getRoom(actorRoomId) : null;
    const actorPersonaName =
      actorRoom?.personas.find((p) => p.id === actorRoom.activePersonaId)?.name ||
      actorRoom?.personas[0]?.name ||
      actorRoom?.name;
    const task = kernel.updateScheduledTask(taskId, {
      title: typeof params.title === "string" ? params.title : undefined,
      mode:
        params.mode === "notify" || params.mode === "execute"
          ? params.mode
          : undefined,
      roomId: typeof params.roomId === "string" ? params.roomId : undefined,
      personaId: typeof params.personaId === "string" ? params.personaId : undefined,
      prompt: typeof params.prompt === "string" ? params.prompt : undefined,
      kind:
        params.kind === "once" || params.kind === "interval" || params.kind === "cron"
          ? params.kind
          : undefined,
      runAt: typeof params.runAt === "string" ? params.runAt : undefined,
      delaySeconds:
        typeof params.delaySeconds === "number" && Number.isFinite(params.delaySeconds)
          ? params.delaySeconds
          : undefined,
      intervalSeconds:
        typeof params.intervalSeconds === "number" && Number.isFinite(params.intervalSeconds)
          ? params.intervalSeconds
          : undefined,
      cronExpr: typeof params.cronExpr === "string" ? params.cronExpr : undefined,
      maxRuns:
        typeof params.maxRuns === "number" && Number.isFinite(params.maxRuns)
          ? params.maxRuns
          : undefined,
      ...(updatedTargetId
        ? isUpdatedFixedRoute && actorRoomId
          ? {
              fixedRoute: true,
              fromRoomId: actorRoomId,
              fromPersonaName: actorPersonaName,
              routeChain: updatedRoute?.routeChain,
              routeHop: updatedRoute?.routeHop,
            }
          : {
              fixedRoute: false,
            }
        : {}),
    });
    return { ok: true, text: `已更新定时任务：\n${formatTaskLine(task)}`, data: { task } };
  }

  if (action === "delete") {
    const deleted = kernel.deleteScheduledTask(taskId);
    return deleted
      ? { ok: true, text: `已删除定时任务：${taskId}`, data: { deleted: true, taskId } }
      : { ok: false, text: `未找到定时任务：${taskId}` };
  }

  return {
    ok: false,
    text: `不支持的 action="${action}"，可选：create | list | pause | resume | update | delete`,
  };
}
