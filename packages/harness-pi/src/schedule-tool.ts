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
  normalizeRouteChain,
  readActiveRouteChain,
  tierOf,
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
  const explicitRoomId = typeof params.roomId === "string" ? params.roomId.trim() : "";
  const incomingRouteChain = options?.routeChain ?? readActiveRouteChain(kernel, actorRoomId);
  const wakeOptions = {
    fixedRoutes: options?.fixedRoutes,
    routeChain: incomingRouteChain,
    maxHops: options?.maxHops,
  };

  // Cross-room wakes require permission. A fixed route grants delivery, not ownership of the target's other tasks.
  const deny = (reason: string) => ({ ok: false as const, text: reason });
  const actorTier = tierOf(kernel, actorRoomId);
  const taskId = String(params.taskId || "").trim();
  const existingTask = taskId && ["pause", "resume", "update", "delete"].includes(action)
    ? kernel.getScheduledTask(taskId)
    : null;
  const targetRoomId = explicitRoomId || (action === "update" ? existingTask?.roomId : undefined) || actorRoomId || "";
  if (existingTask && existingTask.roomId !== actorRoomId) {
    if (actorTier === "user" && existingTask.fromRoomId !== actorRoomId) {
      return deny("该定时任务不属于本房间，无权操作。");
    }
    if (action !== "update" || targetRoomId !== existingTask.roomId) {
      const wake = canWake(kernel, actorRoomId, existingTask.roomId, wakeOptions);
      if (!wake.ok) return deny(wake.reason || "该定时任务不属于本房间，无权操作。");
    }
  }
  const isCrossRoom = Boolean(targetRoomId && targetRoomId !== actorRoomId);
  if (actorTier === "user" && isCrossRoom &&
      ((action === "create" && params.purpose === "self_check") ||
       (action === "update" && existingTask?.purpose === "self_check"))) {
    return deny("后台复查只能在发起工作的员工房间运行。跨房汇报请使用 user_task。");
  }
  const targetPersonaId =
    (typeof params.personaId === "string" && params.personaId.trim()) ||
    (!isCrossRoom && defaultPersonaId && defaultPersonaId.trim()) ||
    undefined;

  if (action === "list") {
    if (targetRoomId && targetRoomId !== actorRoomId && !canRead(kernel, actorRoomId, targetRoomId)) {
      return deny("无权查看其他房间的定时任务（需老板 @ 授权）。");
    }
    const wantAll = Boolean(params.allRooms) && actorTier !== "user";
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

  const sameTarget = existingTask?.roomId === targetRoomId;
  let crossRoomRoute: Pick<ScheduledTask, "fixedRoute" | "fromRoomId" | "fromPersonaName" | "routeChain" | "routeHop"> | undefined;
  if (isCrossRoom && (action === "create" || action === "update")) {
    const fromRoomId = (sameTarget ? existingTask?.fromRoomId : undefined) || actorRoomId;
    if (!fromRoomId || fromRoomId !== actorRoomId) {
      const editorWake = canWake(kernel, actorRoomId, targetRoomId, wakeOptions);
      if (!editorWake.ok) return deny(editorWake.reason || "无权为其他房间设置定时任务。");
    }

    // The stored destination is the previous delivery, while rooms before it still count as ancestors.
    const savedChain = normalizeRouteChain(sameTarget ? existingTask?.routeChain : undefined);
    if (savedChain.at(-1) === targetRoomId) savedChain.pop();
    const routeChain = incomingRouteChain.length > 0
      ? [...savedChain.filter((id) => id !== fromRoomId && !incomingRouteChain.includes(id)), ...incomingRouteChain]
      : savedChain;
    const wake = canWake(kernel, fromRoomId, targetRoomId, { ...wakeOptions, routeChain });
    if (!wake.ok || !fromRoomId) return deny(wake.reason || "无权为其他房间设置定时任务。");

    if (!sameTarget || incomingRouteChain.length > 0) {
      const sourceRoom = kernel.getRoom(fromRoomId);
      crossRoomRoute = {
        fixedRoute: Boolean(wake.viaFixedRoute),
        fromRoomId,
        fromPersonaName: (sameTarget ? existingTask?.fromPersonaName : undefined) ??
          sourceRoom?.personas.find((p) => p.id === sourceRoom.activePersonaId)?.name ??
          sourceRoom?.personas[0]?.name ?? sourceRoom?.name,
        ...advanceRouteChain(routeChain, fromRoomId, targetRoomId),
      };
    }
  }

  const localRouteChain = targetRoomId === actorRoomId && incomingRouteChain.length > 0
    ? [...new Set([...(existingTask?.routeChain ?? []), ...incomingRouteChain])]
    : undefined;
  const localRoute = localRouteChain ? {
    routeChain: localRouteChain,
    routeHop: Math.max(1, localRouteChain.length - 1),
  } : undefined;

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
      ...(crossRoomRoute ?? localRoute),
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
    const task = kernel.updateScheduledTask(taskId, {
      title: typeof params.title === "string" ? params.title : undefined,
      mode:
        params.mode === "notify" || params.mode === "execute"
          ? params.mode
          : undefined,
      roomId: explicitRoomId || undefined,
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
      ...(crossRoomRoute ?? { ...(explicitRoomId && !sameTarget ? { fixedRoute: false } : {}), ...localRoute }),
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
