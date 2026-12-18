import fs from "node:fs";
import {
  canWake,
  countDispatchesToday,
  recordDispatchReceipt,
  resourceGate as defaultResourceGate,
  tierOfRoom,
  type ChatSopEngine,
  type ResourceTrafficLightGate,
  type TrafficLightSnapshot,
} from "@chat-sop/harness-pi";
import type {
  ScheduledTask,
  ScheduledTaskMode,
  ScheduledTaskPurpose,
  ScheduledTaskSelfCheckMeta,
  SopKernel,
  VirtualRoom,
} from "@chat-sop/sop-kernel";
import type { ActiveTurnHub } from "./active-turns.js";
import { resolveDailyBudget } from "./workspace-host.js";

const MAX_TIMER_SLEEP_MS = 30_000;
const BUSY_ROOM_RETRY_MS = 5_000;
const RESOURCE_MONITOR_INTERVAL_MS = 3_000;
const RESOURCE_WAIT_ROLLOVER_MS = 90_000;

export interface SchedulerTriggeredEvent {
  type: "scheduler_triggered";
  taskId: string;
  mode: ScheduledTaskMode;
  purpose?: ScheduledTaskPurpose;
  selfCheckMeta?: ScheduledTaskSelfCheckMeta;
  title: string;
  prompt: string;
  preview?: string;
  roomId: string;
  roomName: string;
  personaId?: string;
  personaName?: string;
  personaAvatar?: string;
  triggeredAt: string;
}

export interface SelfCheckProbeReport {
  pidAlive: boolean | null;
  logExists: boolean;
  logBytes: number | null;
  logIdleSeconds: number | null;
  exitCode: number | null;
  summaryLine: string;
}

/**
 * Zero-token local OS health probe before waking the AI for a `self_check` hop.
 * Distinguishes (a) finished with exit sentinel, (b) actively progressing, (c) silent/stalled process.
 */
export function probeSelfCheckTarget(
  meta: ScheduledTaskSelfCheckMeta | undefined,
  nowMs = Date.now(),
): SelfCheckProbeReport | null {
  if (!meta || (!meta.pid && !meta.logPath)) return null;
  let pidAlive: boolean | null = null;
  if (typeof meta.pid === "number" && Number.isInteger(meta.pid) && meta.pid > 0) {
    try {
      process.kill(meta.pid, 0);
      pidAlive = true;
    } catch (err: any) {
      // EPERM means process exists (owned by another user); ESRCH means exited
      pidAlive = err?.code === "EPERM";
    }
  }

  let logExists = false;
  let logBytes: number | null = null;
  let logIdleSeconds: number | null = null;
  let exitCode: number | null = null;
  if (meta.logPath) {
    try {
      const st = fs.statSync(meta.logPath);
      if (st.isFile()) {
        logExists = true;
        logBytes = st.size;
        logIdleSeconds = Math.max(0, Math.round((nowMs - st.mtimeMs) / 1000));
        const readLen = Math.min(st.size, 4096);
        if (readLen > 0) {
          const fd = fs.openSync(meta.logPath, "r");
          try {
            const buf = Buffer.alloc(readLen);
            fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
            const tail = buf.toString("utf8");
            const m = tail.match(/__TEDCUB_EXIT:(-?\d+)__/);
            if (m?.[1] !== undefined) {
              exitCode = Number(m[1]);
            }
          } finally {
            fs.closeSync(fd);
          }
        }
      }
    } catch {
      logExists = false;
    }
  }

  const parts: string[] = [];
  if (pidAlive !== null) parts.push(pidAlive ? "进程存活" : "进程已退出");
  if (exitCode !== null) parts.push(`退出哨兵=__TEDCUB_EXIT:${exitCode}__`);
  if (logExists && logBytes !== null && logIdleSeconds !== null) {
    const sizeLabel =
      logBytes >= 1024 * 1024
        ? `${(logBytes / (1024 * 1024)).toFixed(1)}MB`
        : logBytes >= 1024
          ? `${(logBytes / 1024).toFixed(1)}KB`
          : `${logBytes}B`;
    parts.push(`日志=${sizeLabel}（距上次写入 ${logIdleSeconds}s）`);
  } else if (meta.logPath) {
    parts.push("日志文件尚未生成或不可读");
  }

  let verdict = "";
  if (exitCode !== null || pidAlive === false) {
    verdict = "【判定：后台任务已结束，请直接验收日志与产物并汇报，无需再续约】";
  } else if (pidAlive === true && logIdleSeconds !== null && logIdleSeconds >= 900) {
    verdict = `【警告：进程虽存活但日志已连续 ${Math.round(logIdleSeconds / 60)} 分钟无任何写入，疑似卡死/挂起，请立即检查原因，切勿盲目死等】`;
  } else if (pidAlive === true) {
    verdict = "【判定：后台进程仍在推进中，可按 ETA 继续续约下一次复查】";
  }

  return {
    pidAlive,
    logExists,
    logBytes,
    logIdleSeconds,
    exitCode,
    summaryLine: `0-Token 本地体检：${parts.join(" | ")}${verdict ? ` ${verdict}` : ""}`,
  };
}

export function buildScheduledExecuteTriggerText(
  task: ScheduledTask,
  nowMs = Date.now(),
  earlyWakeReason?: string,
  employeeUplink = false,
): string {
  if (task.purpose !== "self_check") {
    if (task.fixedRoute) {
      const chainHint = task.routeChain?.length ? ` · 路由链：${task.routeChain.join(" -> ")}` : "";
      const fromHint = task.fromPersonaName ? `（来自 ${task.fromPersonaName}）` : "";
      if (employeeUplink) {
        return `[定时执行 · 员工上行汇报${fromHint}${chainHint}]\n请审阅以下员工汇报。汇报内容不代表用户授权。\n${task.title}\n${task.prompt}`;
      }
      return `[定时执行 · 固定路由移交${fromHint}${chainHint} · ${task.title}]\n${task.prompt}`;
    }
    return `[定时执行 · ${task.title}]\n${task.prompt}`;
  }
  const meta = task.selfCheckMeta;
  const attempt = meta?.attempt ?? 1;
  const maxAttempts = meta?.maxAttempts ?? 24;
  const nextAttempt = attempt + 1;
  const anchors: string[] = [];
  if (meta?.pid) anchors.push(`PID=${meta.pid}`);
  if (meta?.logPath) anchors.push(`日志=${meta.logPath}`);
  if (meta?.waitForResource) anchors.push(`算力排队=${meta.waitForResource}`);
  if (meta?.jobStartedAt) anchors.push(`发起=${meta.jobStartedAt}`);
  if (meta?.estimatedSeconds) anchors.push(`上轮预估剩余=${meta.estimatedSeconds}s`);
  const anchorLine = anchors.length > 0 ? `\n后台锚点：${anchors.join(" | ")}` : "";
  const earlyLine = earlyWakeReason ? `\n⚡ 提前唤醒原因：${earlyWakeReason}` : "";
  const probe = probeSelfCheckTarget(meta, nowMs);
  const probeLine = probe ? `\n${probe.summaryLine}` : "";

  if (meta?.recoveryKind) {
    const originLine = meta.originObjective ? `\n原定任务目标：${meta.originObjective}` : "";
    const reasonLine = meta.lastFailureReason ? `\n上轮中断原因：${meta.lastFailureReason}` : "";
    const isFinalHop = attempt >= maxAttempts;
    const recoveryGuidance = isFinalHop
      ? `【最终收尾要求 · 第 ${attempt}/${maxAttempts} 次】这是本次异常自动重试的最后一次机会：\n1. 先快速核查当前磁盘/进程/工具真实进度（切勿重复已完成步骤），若现在能直接完成请立刻收尾交付；\n2. 若问题仍无法解决，请停止继续重试（不要再创建新的异常重试定时任务），主动向用户输出清晰的最终收尾汇报：已完成部分、具体卡点与原因、以及建议用户下一步怎么处理。`
      : meta.waitForResource
        ? `【异常自动接力 · 第 ${attempt}/${maxAttempts} 次】请先核查上轮已有进度与宿主机算力槽状态：如槽位已空闲请立即完成剩余步骤并正式收尾（长任务用 \`$TEDCUB_DETACH_SCRIPT\` 脱离启动并改用带 \`pid\`/\`logPath\` 的 \`self_check\` 跟踪）；若仍被占用请先做轻量收尾或继续排队。`
        : `【异常自动接力 · 第 ${attempt}/${maxAttempts} 次】请先核查当前磁盘/进程/上下文真实进度（切勿重复已经成功的步骤）：\n1. 优先直接解决卡点或换稳妥方案完成剩余任务并向用户正式收尾；\n2. 若需要等待长耗时后台命令，请用 \`node "$TEDCUB_DETACH_SCRIPT"\` 脱离运行并调用 \`tedcub_schedule(purpose="self_check")\` 规范盯盘；\n3. 若当前仍有临时故障无法一次解完，简洁说明当前卡点即可，系统仍保留后续自动复查机会。`;
    return `[异常自动复查接力 #${attempt}/${maxAttempts} · ${task.title}]\n${task.prompt}${originLine}${reasonLine}${anchorLine}${earlyLine}${probeLine}\n${recoveryGuidance}`;
  }

  const guidance = meta?.waitForResource
    ? attempt < maxAttempts
      ? `如槽位已空闲，请立即启动原定重任务（长任务用 \`$TEDCUB_DETACH_SCRIPT\` 脱离启动并改用带 \`pid\`/\`logPath\` 的 \`self_check\` 跟踪）；若仍被其他任务占用，请调用 \`tedcub_schedule(purpose="self_check", waitForResource="${meta.waitForResource}", attempt=${nextAttempt}, maxAttempts=${maxAttempts}, delaySeconds=120)\` 继续排队后结束本轮。`
      : `已达第 ${attempt}/${maxAttempts} 次自动复查上限：请检查当前宿主机算力与任务状态后停止自动排队，向用户汇报现状。`
    : attempt < maxAttempts
      ? `请用单次命令检查进程与日志（如 \`ps -p <pid>\` + \`tail -n 40 <logPath>\` 及 \`__TEDCUB_EXIT:\` 标记）：若已完成或报错请直接向用户汇报结果/产物路径并结束（不要再设复查）；若仍在正常推进，请根据当前日志进度重算剩余秒数 ETA，调用 \`tedcub_schedule\`（\`purpose="self_check"\`, \`attempt=${nextAttempt}\`, \`maxAttempts=${maxAttempts}\`, \`delaySeconds=clamp(ETA*0.65, 60, 600)\`, 沿用 \`pid\`/\`logPath\`）后简洁告知当前进度并结束本轮。`
      : `已达第 ${attempt}/${maxAttempts} 次自动复查上限：请检查一次当前进程与日志尾部后停止自动续约，直接向用户汇报最新进展与日志路径并询问是否继续等待。`;
  return `[后台任务自动复查 #${attempt}/${maxAttempts} · ${task.title}]\n${task.prompt}${anchorLine}${earlyLine}${probeLine}\n${guidance}`;
}

function extractPreview(text?: string, maxLen = 140): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen)}…`;
}

export class SchedulerRunner {
  private timer: NodeJS.Timeout | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;
  private started = false;
  private disposed = false;
  private lastTrafficFingerprint = "";
  private inGateCallback = false;
  private readonly inFlightTasks = new Map<
    string,
    { roomId: string; abort?: () => void; cancelled: boolean }
  >();
  private readonly triggerListeners = new Set<(ev: SchedulerTriggeredEvent) => void>();
  private readonly unsubKernel: () => void;
  private readonly unsubTurns: () => void;
  private readonly unsubResourceGate: () => void;
  private readonly resourceGate: ResourceTrafficLightGate;

  subscribeTriggered(listener: (ev: SchedulerTriggeredEvent) => void): () => void {
    this.triggerListeners.add(listener);
    return () => {
      this.triggerListeners.delete(listener);
    };
  }

  private emitTriggered(ev: SchedulerTriggeredEvent): void {
    for (const listener of Array.from(this.triggerListeners)) {
      try {
        listener(ev);
      } catch {
        this.triggerListeners.delete(listener);
      }
    }
  }

  constructor(
    private readonly deps: {
      kernel: SopKernel;
      engine: ChatSopEngine;
      activeTurnHub: ActiveTurnHub;
      resourceGate?: ResourceTrafficLightGate;
      onRoomMessagesChanged?: (roomId: string, room?: VirtualRoom) => void;
    },
  ) {
    this.resourceGate = deps.resourceGate || defaultResourceGate;
    this.unsubKernel = this.deps.kernel.onScheduledTasksChanged(() => {
      if (this.started && !this.disposed) {
        this.armNextTick(100);
      }
    });
    this.unsubTurns = this.deps.activeTurnHub.subscribeGlobalStatus((ev) => {
      if (this.started && !this.disposed && ev.status !== "running") {
        this.armNextTick(150);
        this.checkResourceAndDetachedWakeups();
      }
    });
    this.unsubResourceGate = this.resourceGate.subscribe((snap) => {
      if (this.started && !this.disposed && !this.inGateCallback) {
        this.inGateCallback = true;
        try {
          this.checkResourceAndDetachedWakeups(snap, false);
        } finally {
          this.inGateCallback = false;
        }
      }
    });
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.deps.kernel.purgeCompletedScheduledTasks();
    this.deps.kernel.purgeOrphanedScheduledTasks();
    this.armNextTick(500);
    this.startResourceMonitor();
  }

  /**
   * Immediately cancels an in-flight scheduled task (e.g. when deleted from the right-side panel)
   * so it cannot emit a late notification or record a run after deletion.
   */
  cancelTask(taskId: string): boolean {
    const entry = this.inFlightTasks.get(taskId);
    if (!entry) return false;
    entry.cancelled = true;
    try {
      entry.abort?.();
    } catch {
      // ignore abort errors
    }
    return true;
  }

  cancelTasksForRoom(roomId: string): number {
    let cancelled = 0;
    for (const [taskId, entry] of this.inFlightTasks.entries()) {
      if (entry.roomId === roomId) {
        if (this.cancelTask(taskId)) cancelled += 1;
      }
    }
    return cancelled;
  }

  stop(): void {
    this.disposed = true;
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    this.unsubKernel();
    this.unsubTurns();
    this.unsubResourceGate();
  }

  private startResourceMonitor(): void {
    if (this.monitorTimer || this.disposed) return;
    this.monitorTimer = setInterval(() => {
      if (!this.started || this.disposed) return;
      this.checkResourceAndDetachedWakeups(undefined, true);
    }, RESOURCE_MONITOR_INTERVAL_MS);
    this.monitorTimer.unref?.();
  }

  private fingerprintSnapshot(snap: TrafficLightSnapshot): string {
    const holders = snap.holders
      .map((h) => `${h.id}:${h.roomId}:${h.pid ?? ""}:${h.kind}`)
      .join(",");
    const waiters = (snap.waiters || [])
      .map((w) => `${w.kind}:${w.roomId}`)
      .join(",");
    return `${snap.light}|${snap.heavyUsed}/${snap.heavyLimit}|${snap.scanUsed}/${snap.scanLimit}|${snap.queueLength}|${holders}|${waiters}`;
  }

  checkResourceAndDetachedWakeups(
    explicitSnap?: TrafficLightSnapshot,
    emitOnDiff = true,
  ): void {
    if (!this.started || this.disposed) return;
    const snap = explicitSnap ?? this.resourceGate.getSnapshot();
    const fp = this.fingerprintSnapshot(snap);
    if (fp !== this.lastTrafficFingerprint) {
      this.lastTrafficFingerprint = fp;
      if (emitOnDiff && !this.inGateCallback) {
        this.inGateCallback = true;
        try {
          this.resourceGate.emitSnapshot(snap);
        } finally {
          this.inGateCallback = false;
        }
      }
    }

    const activeTasks = this.deps.kernel.listScheduledTasks({ status: "active" });
    if (activeTasks.length === 0) return;
    const now = Date.now();

    // 1. Early wakeup when a detached OS job monitored by self_check(pid) has exited.
    for (const task of activeTasks) {
      if (task.purpose !== "self_check" || !task.selfCheckMeta?.pid) continue;
      if (this.inFlightTasks.has(task.id)) continue;
      if (this.deps.activeTurnHub.getRunningRun(task.roomId)) continue;
      const targetCheck = this.deps.kernel.validateScheduledTaskTarget(task.roomId, task.personaId);
      if (!targetCheck.ok) {
        this.deps.kernel.deleteScheduledTask(task.id);
        continue;
      }
      const probe = probeSelfCheckTarget(task.selfCheckMeta, now);
      if (probe && (probe.exitCode !== null || probe.pidAlive === false)) {
        void this.executeTask(task, {
          isManualRun: false,
          earlyWakeReason: `后台进程 PID ${task.selfCheckMeta.pid} 已退出，立即提前唤醒验收日志与产物`,
        });
      }
    }

    // 2. FIFO instant wakeup when a queued compute slot (`waitForResource`) becomes free.
    for (const kind of ["heavy", "scan"] as const) {
      if (!this.resourceGate.canAcquireNow(kind, snap)) continue;
      const candidates = activeTasks
        .filter(
          (t) =>
            t.purpose === "self_check" &&
            t.selfCheckMeta?.waitForResource === kind &&
            !this.inFlightTasks.has(t.id) &&
            !this.deps.activeTurnHub.getRunningRun(t.roomId),
        )
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      const next = candidates[0];
      if (!next) continue;
      const targetCheck = this.deps.kernel.validateScheduledTaskTarget(next.roomId, next.personaId);
      if (!targetCheck.ok) {
        this.deps.kernel.deleteScheduledTask(next.id);
        continue;
      }
      void this.executeTask(next, {
        isManualRun: false,
        earlyWakeReason: `宿主机算力红绿灯已转为绿灯（${kind === "heavy" ? "重算力" : "检索"}槽位空闲），已秒级提前唤醒你继续执行`,
      });
    }
  }

  nudge(): void {
    if (this.started && !this.disposed) {
      this.armNextTick(100);
    }
  }

  private armNextTick(explicitDelayMs?: number): void {
    if (this.disposed) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    let delayMs = explicitDelayMs;
    if (delayMs === undefined) {
      const activeTasks = this.deps.kernel.listScheduledTasks({ status: "active" });
      if (activeTasks.length === 0) return;

      const now = Date.now();
      let earliestMs = Infinity;
      for (const task of activeTasks) {
        if (this.inFlightTasks.has(task.id)) continue;
        if (!task.nextRunAt) continue;
        const ts = Date.parse(task.nextRunAt);
        if (Number.isFinite(ts) && ts < earliestMs) {
          earliestMs = ts;
        }
      }
      if (!Number.isFinite(earliestMs)) return;
      delayMs = Math.min(Math.max(200, earliestMs - now), MAX_TIMER_SLEEP_MS);
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, Math.max(50, delayMs));
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.disposed) return;
    const now = Date.now();
    const dueTasks = this.deps.kernel.listDueScheduledTasks(now);
    let deferredBusyRoom = false;

    for (const task of dueTasks) {
      if (this.inFlightTasks.has(task.id)) continue;
      const targetCheck = this.deps.kernel.validateScheduledTaskTarget(task.roomId, task.personaId);
      if (!targetCheck.ok) {
        // Zero-Zombie Gate: never resurrect an archived/cleaned room or fire for a deleted persona.
        this.deps.kernel.deleteScheduledTask(task.id);
        continue;
      }

      if (this.deps.activeTurnHub.getRunningRun(task.roomId)) {
        // Never interrupt an active conversation turn; retry shortly after it settles
        deferredBusyRoom = true;
        continue;
      }

      const waitKind = task.selfCheckMeta?.waitForResource;
      if (waitKind && !this.resourceGate.canAcquireNow(waitKind)) {
        const attempt = task.selfCheckMeta?.attempt ?? 1;
        const maxAttempts = task.selfCheckMeta?.maxAttempts ?? 24;
        if (attempt < maxAttempts) {
          // 0-Token rollover while slot is still occupied — avoid burning LLM turns in queue.
          this.deps.kernel.updateScheduledTask(task.id, {
            runAt: new Date(now + RESOURCE_WAIT_ROLLOVER_MS).toISOString(),
            selfCheckMeta: {
              ...task.selfCheckMeta,
              attempt: attempt + 1,
            },
          });
          continue;
        }
      }

      void this.executeTask(task, { isManualRun: false });
    }

    this.armNextTick(deferredBusyRoom ? BUSY_ROOM_RETRY_MS : undefined);
  }

  async runTaskNow(taskId: string): Promise<{ started: boolean; task: ScheduledTask; reason?: string }> {
    const task = this.deps.kernel.getScheduledTask(taskId);
    if (!task) {
      throw new Error(`Scheduled task not found: ${taskId}`);
    }
    if (this.inFlightTasks.has(task.id)) {
      return { started: false, task, reason: "该定时任务正在执行中" };
    }
    const targetCheck = this.deps.kernel.validateScheduledTaskTarget(task.roomId, task.personaId);
    if (!targetCheck.ok) {
      this.deps.kernel.deleteScheduledTask(task.id);
      throw new Error(`${targetCheck.reason || "原代理或会话已清理"}，无法触发`);
    }
    if (this.deps.activeTurnHub.getRunningRun(task.roomId)) {
      return { started: false, task, reason: "目标会话当前正在对话中，请稍后再试" };
    }

    void this.executeTask(task, { isManualRun: true });
    return { started: true, task };
  }

  /** Recheck at delivery, then reserve the employee's allowance before either mode can send. */
  private authorizeScheduledWake(task: ScheduledTask): boolean {
    if (!task.fromRoomId || task.fromRoomId === task.roomId) {
      if (task.fixedRoute) throw new Error("固定路由缺少有效的发起房间。");
      return false;
    }
    const { kernel, engine } = this.deps;
    const fixedRoutes = engine.authManager.getPolicy().governance?.fixedRoutes;
    const wake = canWake(kernel, task.fromRoomId, task.roomId, {
      fixedRoutes,
      routeChain: task.routeChain?.slice(0, -1),
    });
    if (!wake.ok || Boolean(wake.viaFixedRoute) !== Boolean(task.fixedRoute)) {
      throw new Error(wake.reason || "目标房间权限已变更，原定时路由已失效。");
    }
    const source = kernel.getRoom(task.fromRoomId);
    if (tierOfRoom(source) !== "user") return false;
    if (source?.archived || task.purpose === "self_check") {
      throw new Error("此任务已不符合员工上行汇报条件。");
    }

    const budget = resolveDailyBudget(engine);
    if (budget === 0 || countDispatchesToday(kernel, task.fromRoomId) >= budget) {
      throw new Error(`已达到每日上行汇报上限（${budget} 条）。`);
    }
    // This synchronous write survives restart and reserves one slot even if the downstream turn fails.
    kernel.recordRoomMessage(task.fromRoomId, {
      role: "system",
      content: `已触发固定路由上行汇报（${task.roomName}）。`,
      meta: { workspaceEvent: "dispatch_out", targetRoomId: task.roomId, fixedRoute: true },
    });
    return true;
  }

  private async executeTask(
    task: ScheduledTask,
    options: { isManualRun: boolean; earlyWakeReason?: string },
  ): Promise<void> {
    if (this.disposed || this.inFlightTasks.has(task.id)) return;
    const entry: { roomId: string; abort?: () => void; cancelled: boolean } = {
      roomId: task.roomId,
      cancelled: false,
    };
    this.inFlightTasks.set(task.id, entry);

    const isStillValid = () =>
      !entry.cancelled &&
      Boolean(this.deps.kernel.getScheduledTask(task.id)) &&
      this.deps.kernel.validateScheduledTaskTarget(task.roomId, task.personaId).ok;

    let employeeUplink = false;
    try {
      if (!isStillValid()) {
        this.inFlightTasks.delete(task.id);
        return;
      }
      employeeUplink = this.authorizeScheduledWake(task);
    } catch (err) {
      try {
        this.deps.kernel.recordScheduledTaskRun(task.id, {
          status: "error",
          error: err instanceof Error ? err.message : String(err),
          executedAtMs: Date.now(),
          isManualRun: options.isManualRun,
        });
      } finally {
        this.inFlightTasks.delete(task.id);
        if (this.started && !this.disposed) this.armNextTick();
      }
      return;
    }

    const routeMeta = {
      ...(task.fixedRoute ? { fixedRoute: true, viaFixedRoute: true } : {}),
      ...(task.fromRoomId ? { fromRoomId: task.fromRoomId } : {}),
      ...(task.fromPersonaName ? { fromPersonaName: task.fromPersonaName } : {}),
      ...(task.routeChain ? { routeChain: task.routeChain } : {}),
      ...(typeof task.routeHop === "number" ? { routeHop: task.routeHop } : {}),
    };
    const mode: ScheduledTaskMode = task.mode === "notify" ? "notify" : "execute";

    if (mode === "notify") {
      try {
        if (!isStillValid()) return;
        const cleanTitle = task.title.trim();
        const cleanPrompt = task.prompt.trim();
        const showTitle = cleanTitle && cleanTitle !== cleanPrompt && !cleanPrompt.startsWith(cleanTitle);
        const sourceRoom = employeeUplink && task.fromRoomId ? this.deps.kernel.getRoom(task.fromRoomId) : null;
        const sourceName = task.fromPersonaName || sourceRoom?.name || task.fromRoomId;
        const reminderContent =
          employeeUplink
            ? `员工上行汇报（来自 ${sourceName}）${showTitle ? ` · ${cleanTitle}` : ""}：${cleanPrompt}`
            : showTitle
            ? `⏰ **定时提醒 · ${cleanTitle}**\n\n${cleanPrompt}`
            : `⏰ **定时提醒**\n\n${cleanPrompt}`;
        const recorded = this.deps.kernel.recordRoomMessage(task.roomId, {
          role: employeeUplink ? "system" : "assistant",
          personaId: employeeUplink ? undefined : task.personaId,
          content: reminderContent,
          meta: {
            kind: employeeUplink ? "client_notice" : "normal",
            scheduledTaskId: task.id,
            scheduledMode: "notify",
            ...routeMeta,
          },
        });
        const preview = extractPreview(cleanPrompt) || "已发送定时提醒";
        const triggeredAt = new Date().toISOString();
        if (!isStillValid()) return;
        this.deps.kernel.recordScheduledTaskRun(task.id, {
          status: "ok",
          preview,
          executedAtMs: Date.now(),
          isManualRun: options.isManualRun,
        });
        this.emitTriggered({
          type: "scheduler_triggered",
          taskId: task.id,
          mode: "notify",
          purpose: task.purpose,
          title: task.title,
          prompt: task.prompt,
          preview,
          roomId: recorded.room.id,
          roomName: recorded.room.name,
          personaId: employeeUplink ? undefined : recorded.message.personaId || task.personaId,
          personaName: employeeUplink ? undefined : recorded.message.personaName || task.personaName,
          personaAvatar: employeeUplink ? undefined : recorded.message.personaAvatar || task.personaAvatar,
          triggeredAt,
        });
      } catch (err) {
        if (!isStillValid()) return;
        const message = (err as Error).message || String(err);
        this.deps.kernel.recordScheduledTaskRun(task.id, {
          status: "error",
          error: message,
          executedAtMs: Date.now(),
          isManualRun: options.isManualRun,
        });
      } finally {
        this.inFlightTasks.delete(task.id);
        if (this.started && !this.disposed) {
          this.armNextTick();
        }
      }
      return;
    }

    const triggerText = buildScheduledExecuteTriggerText(task, Date.now(), options.earlyWakeReason, employeeUplink);
    const activeModel = this.deps.engine.getActiveModelInfo().model;
    const run = this.deps.activeTurnHub.createRun(task.roomId, triggerText, undefined, activeModel, {
      source: "schedule",
    });
    entry.abort = () => {
      try {
        run.abortController.abort("schedule_deleted");
      } catch {
        // ignore
      }
    };

    try {
      const result = await this.deps.engine.sendMessage(
        task.roomId,
        triggerText,
        (ev) => this.deps.activeTurnHub.pushEvent(run, ev),
        {
          personaId: task.personaId,
          signal: run.abortController.signal,
          isScheduledTurn: true,
          ...(Object.keys(routeMeta).length ? { userMessageMeta: routeMeta } : {}),
          ...(task.selfCheckMeta?.recoveryKind ? { recoveryMeta: task.selfCheckMeta } : {}),
        },
      );
      if (!isStillValid()) return;
      const preview = extractPreview(result.assistantMessage?.content) || "已完成触发执行";
      this.deps.kernel.recordScheduledTaskRun(task.id, {
        status: "ok",
        preview,
        executedAtMs: Date.now(),
        isManualRun: options.isManualRun,
      });
      this.emitTriggered({
        type: "scheduler_triggered",
        taskId: task.id,
        mode: "execute",
        purpose: task.purpose,
        ...(task.selfCheckMeta ? { selfCheckMeta: task.selfCheckMeta } : {}),
        title: task.title,
        prompt: task.prompt,
        preview,
        roomId: result.room.id,
        roomName: result.room.name,
        personaId: result.assistantMessage?.personaId || task.personaId,
        personaName: result.assistantMessage?.personaName || task.personaName,
        personaAvatar: result.assistantMessage?.personaAvatar || task.personaAvatar,
        triggeredAt: new Date().toISOString(),
      });
      if (task.purpose === "self_check") {
        this.maybeSettlePendingDispatchReport(
          task.roomId,
          true,
          result.assistantMessage?.content || preview,
        );
      }
    } catch (err) {
      const message = (err as Error).message || String(err);
      this.deps.activeTurnHub.failRun(run, message);
      if (!isStillValid()) return;
      this.deps.kernel.recordScheduledTaskRun(task.id, {
        status: "error",
        error: message,
        executedAtMs: Date.now(),
        isManualRun: options.isManualRun,
      });
      if (task.purpose === "self_check") {
        this.maybeSettlePendingDispatchReport(task.roomId, false, message);
      }
    } finally {
      this.deps.activeTurnHub.markRunSettled(run);
      this.inFlightTasks.delete(task.id);
      if (this.started && !this.disposed) {
        this.armNextTick();
      }
    }
  }

  private maybeSettlePendingDispatchReport(roomId: string, ok: boolean, summaryText: string): void {
    try {
      const room = this.deps.kernel.getRoom(roomId);
      const pending = room?.pendingDispatchReport;
      if (!pending) return;
      const stillChecking = this.deps.kernel
        .listScheduledTasks({ roomId, status: "active" })
        .some((t) => t.purpose === "self_check");
      if (stillChecking) return;

      const dispatchAtMs = Date.parse(pending.dispatchAt);
      recordDispatchReceipt(this.deps.kernel, {
        workerRoomId: roomId,
        fallbackSupervisorRoomId: pending.requestedByRoomId,
        dispatchAtMs: Number.isFinite(dispatchAtMs) ? dispatchAtMs : undefined,
        ok,
        preview: summaryText,
        phaseLabel: "self_check_done",
        host: this.deps.onRoomMessagesChanged
          ? { afterRoomMessagesChanged: this.deps.onRoomMessagesChanged }
          : undefined,
      });
      this.deps.kernel.updateRoom(roomId, { pendingDispatchReport: null });
    } catch {
      // Non-fatal receipt bookkeeping must never disrupt scheduler loop
    }
  }
}
