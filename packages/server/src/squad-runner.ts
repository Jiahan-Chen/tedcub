import {
  createRandomPixelAvatar,
  SQUAD_DELEGATE_MARKER,
  type AppLocale,
  type ExecutionStep,
  type GroupOriginExcerpt,
  type InteractivePromptPayload,
  type Persona,
  type RoomSquadState,
  type SopKernel,
  type SquadDelegateSpec,
  type SquadDispatchRunRecord,
  type SquadLiveFlowSnapshot,
  type SquadMemberRunState,
  type SquadPendingApprovalSnapshot,
  type SquadPlanSpec,
  type SquadRemoveSpec,
  type TaskPlanStep,
  type VirtualRoom,
} from "@chat-sop/sop-kernel";
import {
  isManagerPersona,
  tierOf,
  tierOfRoom,
  type ChatSopEngine,
} from "@chat-sop/harness-pi";
import type { ActiveTurnHub } from "./active-turns.js";

export type SquadStreamEvent =
  | {
      type: "squad_snapshot";
      records: SquadDispatchRunRecord[];
      liveFlows: Record<string, SquadLiveFlowSnapshot>;
    }
  | {
      type: "squad_progress";
      record: SquadDispatchRunRecord;
      room?: VirtualRoom;
    }
  | {
      type: "squad_live_flow";
      groupRoomId: string;
      snapshot: SquadLiveFlowSnapshot | null;
    }
  | {
      type: "squad_messages_updated";
      groupRoomId: string;
      room?: VirtualRoom;
    }
  | {
      type: "squad_notice";
      roomId?: string;
      message: string;
    };

export type SquadStreamSubscriber = (ev: SquadStreamEvent) => void;

export interface ExecuteSquadRequest {
  recordKey: string;
  sourceRoomId: string;
  originalUserMessage?: string;
  hadEarlierDirectHistory?: boolean;
  priorDirectExcerpts?: GroupOriginExcerpt[];
  plan: SquadPlanSpec;
  selectedDelegates: SquadDelegateSpec[];
  selectedRemovals?: SquadRemoveSpec[];
  locale?: AppLocale;
}

export interface ResumeSquadRequest {
  recordKey: string;
  mode: "with_latest" | "skip_current";
  locale?: AppLocale;
}

export interface StopSquadOptions {
  reason?: string;
  keepUserMessage?: boolean;
  wait?: boolean;
  followUpText?: string;
  locale?: AppLocale;
}

interface ServerSquadController {
  recordKey: string;
  sourceRoomId: string;
  groupRoomId: string;
  subRoomIds: Set<string>;
  flowAbortController: AbortController;
  activeBackendRoomId: string | null;
  activeBackendRunId: string | null;
  stopRequested: boolean;
  stopSource: "group" | "member" | null;
  stoppedRoomId: string | null;
  record: SquadDispatchRunRecord;
  locale: AppLocale;
}

function isEphemeralSquadPersona(persona: Persona): boolean {
  return Boolean(persona.systemPrompt && persona.systemPrompt.includes(SQUAD_DELEGATE_MARKER));
}

function isAutoConjuredHostPersona(persona: Persona): boolean {
  return persona.id.startsWith("persona_host_");
}

function resolveGroupLeadPersona(
  room: VirtualRoom | null | undefined,
  liveLeadPersonaId?: string,
): Persona | null {
  if (!room || room.personas.length === 0) return null;
  const list = room.personas;
  const explicitIds = [
    liveLeadPersonaId,
    room.primaryPersonaId,
    room.squadState?.leadPersonaId,
  ].filter((id): id is string => Boolean(id));

  for (const id of explicitIds) {
    const found = list.find((p) => p.id === id && !isEphemeralSquadPersona(p));
    if (found) return found;
  }

  const hasDelegates = list.some(isEphemeralSquadPersona);
  if (hasDelegates) {
    const realLead = list.find(
      (p) => !isEphemeralSquadPersona(p) && !isAutoConjuredHostPersona(p),
    );
    if (realLead) return realLead;
  }

  const roleLead = list.find(
    (p) =>
      isAutoConjuredHostPersona(p) ||
      (p.role || "").includes("主理") ||
      (p.role || "").includes("主持") ||
      (p.role || "").includes("统筹"),
  );
  return roleLead || list[0] || null;
}

function normalizePersonBaseName(name: string): string {
  return name.split(/\s*[·•｜|—–-]\s*/)[0]?.trim().toLowerCase() || name.trim().toLowerCase();
}

const INCOMPLETE_BACKGROUND_RE =
  /(?:目前正在(?:并行|后台)?(?:渲染|合成|构建|导出|跑)|正在(?:后台|并行)(?:渲染|合成|构建|导出)|等(?:渲染|合成|导出|出图)完成后(?:我|再|立刻)|稍等片刻.{0,12}(?:出图|完成|汇报)|still\s+(?:rendering|running\s+in\s+background)|will\s+report\s+once\s+(?:finished|done|rendered))/i;

const FINAL_COMPLETION_RE =
  /(?:全部(?:渲染|合成|混剪|导出|校验|跑通|落盘)完毕|已(?:完整)?(?:输出|生成|落盘)到|全部绿灯|转场抽检也过了|all\s+renders?\s+(?:complete|finished|verified))/i;

/**
 * Completion-integrity guard: detects when a spoke replies "currently rendering in background,
 * will report once done" without actually having completed & verified the artifact on disk.
 */
export function detectIncompleteWorkClaim(reply: string): string | null {
  const clean = (reply || "").trim();
  if (!clean) return null;
  // Inspect the concluding portion (last 420 chars) where status claims appear
  const tail = clean.slice(-420);
  if (INCOMPLETE_BACKGROUND_RE.test(tail) && !FINAL_COMPLETION_RE.test(tail)) {
    return "检测到后台任务未完全落地声明，需核验磁盘产物";
  }
  return null;
}

/**
 * Lightweight DAG wave scheduler:
 * - If NO member declares `dependsOn`, returns the single next pending member (100% backward-compatible sequential mode).
 * - If ANY member declares `dependsOn`, returns ALL pending members whose dependencies are already `done`/`skipped`
 *   so independent spokes (e.g. audio + visual assets) run concurrently in one wave.
 */
export function resolveReadyMemberWave(
  members: SquadMemberRunState[],
  startIndex: number,
): number[] {
  const hasAnyDeps = members.some(
    (m) => Array.isArray(m.dependsOn) && m.dependsOn.some((d) => Boolean(d && d.trim())),
  );
  if (!hasAnyDeps) {
    for (let i = Math.max(0, startIndex); i < members.length; i += 1) {
      const st = members[i]?.status;
      if (st !== "done" && st !== "skipped") {
        return [i];
      }
    }
    return [];
  }

  const isDepSatisfied = (depRaw: string): boolean => {
    const dep = depRaw.trim().toLowerCase();
    if (!dep) return true;
    const depBase = normalizePersonBaseName(depRaw);
    const matched = members.find((m) => {
      const n1 = (m.personaName || "").trim().toLowerCase();
      const n2 = (m.specName || "").trim().toLowerCase();
      const r1 = (m.role || "").trim().toLowerCase();
      const b1 = normalizePersonBaseName(m.personaName || m.specName || "");
      return (
        n1 === dep ||
        n2 === dep ||
        r1 === dep ||
        (depBase.length >= 2 && (b1 === depBase || n1.includes(depBase) || r1.includes(depBase)))
      );
    });
    // If dependency name doesn't match any member in this plan, don't deadlock — treat as satisfied
    if (!matched) return true;
    return matched.status === "done" || matched.status === "skipped";
  };

  const ready: number[] = [];
  for (let i = Math.max(0, startIndex); i < members.length; i += 1) {
    const m = members[i];
    if (!m || m.status === "done" || m.status === "skipped") continue;
    const deps = Array.isArray(m.dependsOn) ? m.dependsOn : [];
    if (deps.every(isDepSatisfied)) {
      ready.push(i);
    }
  }
  // Deadlock fallback (e.g. cyclic dependsOn): pick the first pending member cleanly
  if (ready.length === 0) {
    for (let i = Math.max(0, startIndex); i < members.length; i += 1) {
      const st = members[i]?.status;
      if (st !== "done" && st !== "skipped") return [i];
    }
  }
  return ready;
}

function summarizeReplyExcerpt(raw: string, maxLen = 180): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}…`;
}

function createFlowRunId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function upsertStep(list: ExecutionStep[], incoming: ExecutionStep): ExecutionStep[] {
  const idx = list.findIndex((s) => s.id === incoming.id);
  if (idx >= 0) {
    const copy = [...list];
    copy[idx] = { ...copy[idx], ...incoming };
    return copy;
  }
  return [...list, incoming];
}

function inferProjectRootFromLocation(loc: string, kind?: string): string {
  const clean = loc.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!clean.startsWith("/")) return "";
  for (const marker of [
    "/docs/",
    "/scripts/",
    "/src/",
    "/packages/",
    "/prototype/",
    "/masters/",
    "/runs/",
    "/drafts/",
    "/tests/",
    "/shared/",
  ]) {
    const idx = clean.indexOf(marker);
    if (idx > 1) return clean.slice(0, idx);
  }
  if (kind === "folder") return clean;
  const lastSlash = clean.lastIndexOf("/");
  return lastSlash > 1 ? clean.slice(0, lastSlash) : "";
}

/**
 * Backend-Authoritative Squad Pipeline Runner.
 *
 * Completely decouples multi-member group dispatch, member-to-group mirroring, sequential handoff,
 * Lead wrap-up, pause/resume micro-control, and Mid-Flight Steer from any browser tab or WebView.
 * Refreshing, switching rooms, or closing the desktop window NEVER interrupts an in-flight squad
 * pipeline; reconnecting immediately receives a complete live snapshot over SSE.
 */
export class SquadPipelineRunner {
  private readonly runsByKey = new Map<string, SquadDispatchRunRecord>();
  private readonly activeControllersByGroup = new Map<string, ServerSquadController>();
  private readonly activeControllersBySubRoom = new Map<string, ServerSquadController>();
  private readonly liveSnapshotsByGroup = new Map<string, SquadLiveFlowSnapshot>();
  private readonly pendingFollowUpsByGroup = new Map<string, string[]>();
  private readonly subscribers = new Set<SquadStreamSubscriber>();
  private readonly runningStateSubscribers = new Set<() => void>();

  constructor(
    private readonly deps: {
      kernel: SopKernel;
      engine: ChatSopEngine;
      activeTurnHub: ActiveTurnHub;
    },
  ) {
    this.hydrateAndReconcileOnBoot();
    this.bindGlobalTurnStatusListener();
  }

  private extractTurnFailureFromText(content: string): string | null {
    const m = /(?:^|\n)⚠️\s*((?:执行无响应超时|执行超时|工具执行[^\n]*无响应|长任务达到[^\n]*上限|模型接口返回错误|agy\s*CLI\s*执行失败|本轮执行失败)[^\n]*)/i.exec(
      content,
    );
    return m ? m[1].trim() : null;
  }

  /**
   * Inspects a member's sub-room for the latest outcome after the most recent
   * `[主线派单` / `[Task Dispatch` prompt (or after `afterTs` with a small tolerance).
   */
  private inspectSubRoomLatestOutcome(
    subRoomId: string,
    afterTs?: number,
  ):
    | { outcome: "done"; content: string; createdAtTs: number }
    | { outcome: "error"; reason: string; content: string; createdAtTs: number }
    | { outcome: "aborted"; reason: string }
    | { outcome: "none" } {
    try {
      const win = this.deps.kernel.getRoomMessagesWindow(subRoomId, { limit: 25 });
      const msgs = win.messages || [];
      if (msgs.length === 0) return { outcome: "none" };

      let dispatchIdx = -1;
      for (let idx = msgs.length - 1; idx >= 0; idx -= 1) {
        const m = msgs[idx];
        if (m.role === "user" && /^\[(主线派单|Task Dispatch)/i.test((m.content || "").trim())) {
          dispatchIdx = idx;
          break;
        }
      }

      const relevant =
        dispatchIdx >= 0
          ? msgs.slice(dispatchIdx + 1)
          : typeof afterTs === "number" && Number.isFinite(afterTs)
            ? msgs.filter((m) => (Date.parse(m.createdAt) || 0) >= afterTs - 15_000)
            : [];

      for (let idx = relevant.length - 1; idx >= 0; idx -= 1) {
        const m = relevant[idx];
        if (m.role !== "assistant") continue;
        if (m.meta?.aborted) {
          return { outcome: "aborted", reason: "已中途停止" };
        }
        const trimmed = (m.content || "").trim();
        const createdAtTs = Date.parse(m.createdAt) || Date.now();
        const explicitErr =
          (typeof m.meta?.error === "string" && m.meta.error.trim()) ||
          (m.meta?.timedOut ? "执行超时中止" : "") ||
          this.extractTurnFailureFromText(trimmed) ||
          "";
        if (explicitErr) {
          return {
            outcome: "error",
            reason: explicitErr,
            content: trimmed,
            createdAtTs,
          };
        }
        if (trimmed) {
          return {
            outcome: "done",
            content: trimmed,
            createdAtTs,
          };
        }
      }
      return { outcome: "none" };
    } catch {
      return { outcome: "none" };
    }
  }

  /**
   * Idempotently mirrors a member's completed reply into the group chat if not already present.
   */
  private mirrorMemberReplyToGroupIfMissing(
    groupRoomId: string,
    personaId: string,
    content: string,
    meta: Record<string, unknown>,
  ): { mirrored: boolean; room?: VirtualRoom } {
    const clean = content.trim();
    if (!clean) return { mirrored: false, room: this.deps.kernel.getRoom(groupRoomId) ?? undefined };
    const normalizePrefix = (raw: string) => raw.replace(/\s+/g, " ").trim().slice(0, 120);
    const targetPrefix = normalizePrefix(clean);
    try {
      const existingWin = this.deps.kernel.getRoomMessagesWindow(groupRoomId, { limit: 30 });
      const alreadyMirrored = (existingWin.messages || []).some(
        (m) =>
          m.role === "assistant" &&
          m.personaId === personaId &&
          normalizePrefix(m.content || "") === targetPrefix,
      );
      if (alreadyMirrored) {
        return { mirrored: false, room: this.deps.kernel.getRoom(groupRoomId) ?? undefined };
      }
      const recRes = this.deps.kernel.recordRoomMessage(groupRoomId, {
        role: "assistant",
        personaId,
        content: clean,
        meta,
      });
      return { mirrored: true, room: recRes.room };
    } catch {
      return { mirrored: false, room: this.deps.kernel.getRoom(groupRoomId) ?? undefined };
    }
  }

  /**
   * Reconciles a non-running record against true sub-room message history so ZERO ghost
   * `running` states can survive a reload, server restart, or pre-upgrade migration.
   */
  private reconcileRecordAgainstSubRooms(
    rec: SquadDispatchRunRecord,
    options?: { allowPromotePaused?: boolean },
  ): boolean {
    const now = Date.now();
    let changed = false;
    let promotedAny = false;

    for (let i = 0; i < rec.members.length; i += 1) {
      const m = rec.members[i];
      const shouldInspect =
        m.status === "running" ||
        (Boolean(options?.allowPromotePaused) && m.status === "paused");
      if (!shouldInspect) continue;

      if (m.subRoomId && this.deps.activeTurnHub.getRunningRun(m.subRoomId)) {
        continue;
      }

      const outcome = m.subRoomId
        ? this.inspectSubRoomLatestOutcome(m.subRoomId, m.startedAt || rec.updatedAt)
        : ({ outcome: "none" } as const);

      if (outcome.outcome === "done") {
        if (rec.groupRoomId && m.personaId) {
          this.mirrorMemberReplyToGroupIfMissing(rec.groupRoomId, m.personaId, outcome.content, {
            kind: "normal",
            squadMemberTask: m.task,
          });
        }
        rec.members[i] = {
          ...m,
          status: "done",
          liveText: undefined,
          error: undefined,
          statusReason: undefined,
          replyExcerpt: summarizeReplyExcerpt(outcome.content),
          fullReply: outcome.content,
          completedAt: outcome.createdAtTs,
        };
        changed = true;
        promotedAny = true;
      } else if (outcome.outcome === "error") {
        if (rec.groupRoomId && m.personaId && outcome.content) {
          this.mirrorMemberReplyToGroupIfMissing(rec.groupRoomId, m.personaId, outcome.content, {
            kind: "normal",
            squadMemberTask: m.task,
            error: outcome.reason,
          });
        }
        rec.members[i] = {
          ...m,
          status: "error",
          liveText: undefined,
          error: outcome.reason,
          statusReason: outcome.reason,
          replyExcerpt: outcome.content ? summarizeReplyExcerpt(outcome.content) : m.replyExcerpt,
          fullReply: outcome.content || m.fullReply,
          completedAt: outcome.createdAtTs,
        };
        changed = true;
      } else if (m.status === "running") {
        rec.members[i] = {
          ...m,
          status: "paused",
          liveText: undefined,
          statusReason:
            outcome.outcome === "aborted"
              ? "已中途停止，可继续或跳过"
              : "后台执行已中止，已安全归位为暂停",
          completedAt: now,
        };
        changed = true;
      }
    }

    const wasActivePhase =
      rec.phase === "assembling" ||
      rec.phase === "dispatching" ||
      rec.phase === "summarizing";

    if (wasActivePhase || promotedAny) {
      const total = rec.members.length;
      const doneCount = rec.members.filter((m) => m.status === "done").length;
      const nextIdx = rec.members.findIndex(
        (m) => m.status === "paused" || m.status === "error" || m.status === "pending",
      );

      rec.activeSubRoomId = undefined;
      rec.activeStepIndex = undefined;

      if (nextIdx >= 0) {
        const nextMember = rec.members[nextIdx];
        if (nextMember.status === "error") {
          rec.phase = "error";
          rec.pausedAtIndex = nextIdx;
          rec.pausedBy = "group";
          rec.pausedMemberName = nextMember.personaName;
          rec.pausedSubRoomId = nextMember.subRoomId;
          rec.statusText = `已在「${nextMember.personaName}」处异常停机（${doneCount}/${total} 已完成）`;
        } else {
          rec.phase = "paused";
          rec.pausedAtIndex = nextIdx;
          rec.pausedBy = "group";
          rec.pausedMemberName = nextMember.personaName;
          rec.pausedSubRoomId = nextMember.subRoomId;
          rec.statusText =
            doneCount > 0
              ? `已完成 ${doneCount}/${total}，已在「${nextMember.personaName}」处待续传`
              : `已在「${nextMember.personaName}」处暂停，可一键继续`;
        }
      } else {
        // All members are done or skipped — check if Lead already wrapped up after last member
        const lastMemberCompletedAt = rec.members.reduce(
          (acc, m) => Math.max(acc, m.completedAt || 0),
          0,
        );
        let hasLeadWrapUp = false;
        if (rec.groupRoomId && rec.leadPersonaId && lastMemberCompletedAt > 0) {
          try {
            const gWin = this.deps.kernel.getRoomMessagesWindow(rec.groupRoomId, { limit: 10 });
            hasLeadWrapUp = (gWin.messages || []).some(
              (msg) =>
                msg.role === "assistant" &&
                msg.personaId === rec.leadPersonaId &&
                (Date.parse(msg.createdAt) || 0) > lastMemberCompletedAt &&
                !msg.meta?.aborted,
            );
          } catch {
            hasLeadWrapUp = false;
          }
        }
        if (hasLeadWrapUp || doneCount === 0) {
          rec.phase = "done";
          rec.pausedAtIndex = undefined;
          rec.pausedBy = undefined;
          rec.pausedMemberName = undefined;
          rec.pausedSubRoomId = undefined;
          rec.statusText = `已完成 · ${doneCount} 位成员已交付`;
        } else {
          rec.phase = "paused";
          rec.pausedAtIndex = -1;
          rec.pausedBy = "group";
          rec.pausedMemberName = undefined;
          rec.pausedSubRoomId = undefined;
          rec.statusText = `全部成员已完成（${doneCount}/${total}），可一键触发主控收尾`;
        }
      }

      rec.updatedAt = now;
      changed = true;
    }

    return changed;
  }

  private hydrateAndReconcileOnBoot(): void {
    const stored = this.deps.kernel.listSquadRuns(60);
    const now = Date.now();
    for (const rec of stored) {
      const hasRunningMember = rec.members.some((m) => m.status === "running");
      const isNonTerminalActive =
        rec.phase === "assembling" ||
        rec.phase === "dispatching" ||
        rec.phase === "summarizing";
      if (isNonTerminalActive || hasRunningMember) {
        const isRecent = now - (rec.updatedAt || 0) < 24 * 60 * 60 * 1000;
        if (isRecent) {
          this.reconcileRecordAgainstSubRooms(rec);
        } else {
          for (let i = 0; i < rec.members.length; i += 1) {
            if (rec.members[i].status === "running") {
              rec.members[i] = {
                ...rec.members[i],
                status: "paused",
                liveText: undefined,
                statusReason: "已超时归档",
              };
            }
          }
          rec.phase = "done";
          rec.activeSubRoomId = undefined;
          rec.activeStepIndex = undefined;
          rec.statusText = "已结束";
          rec.updatedAt = now;
        }
        this.deps.kernel.saveSquadRun(rec);
        if (rec.groupRoomId) {
          this.syncSquadStateToRoom(rec.groupRoomId, rec);
        }
      }
      this.runsByKey.set(rec.key, rec);
    }

    // Reconcile orphaned/pre-upgrade group rooms that have `room.squadState` in SQLite
    // without a corresponding up-to-date `squad_runs` record (e.g. legacy running nodes).
    const allRooms = this.deps.kernel.listRooms();
    for (const room of allRooms) {
      if (room.kind !== "group" || !room.squadState || !room.squadState.nodes?.length) {
        continue;
      }
      const ss = room.squadState;
      const ssTs = Date.parse(ss.updatedAt) || 0;
      const existingRec = this.findLatestRecordForRoom(room.id);
      if (existingRec && existingRec.groupRoomId === room.id && existingRec.updatedAt >= ssTs - 2000) {
        continue;
      }
      const hasStaleOrResumableNode = ss.nodes.some(
        (n) => n.status === "running" || n.status === "paused" || n.status === "error",
      );
      const isNonTerminalPhase =
        ss.phase === "assembling" ||
        ss.phase === "dispatching" ||
        ss.phase === "summarizing" ||
        ss.phase === "paused" ||
        ss.phase === "error";
      if (!hasStaleOrResumableNode && !isNonTerminalPhase) {
        continue;
      }

      const memberRoomsMap = this.deps.kernel.getGroupMemberDirectRooms(room.id);
      const allPersonas = this.deps.kernel.listPersonas();
      const synthMembers: SquadMemberRunState[] = ss.nodes.map((n) => {
        const matchedPersona =
          room.personas.find(
            (p) =>
              (n.personaId && p.id === n.personaId) ||
              p.name.trim().toLowerCase() === n.name.trim().toLowerCase(),
          ) ||
          allPersonas.find(
            (p) =>
              (n.personaId && p.id === n.personaId) ||
              p.name.trim().toLowerCase() === n.name.trim().toLowerCase(),
          );
        const subRoomId =
          n.subRoomId || (matchedPersona ? memberRoomsMap[matchedPersona.id]?.id : undefined);
        return {
          specName: n.name,
          personaId: matchedPersona?.id || n.personaId,
          personaName: matchedPersona?.name || n.name,
          personaAvatar: matchedPersona?.avatar || createRandomPixelAvatar(n.name),
          role: n.role,
          task: n.task,
          subRoomId,
          status: n.status,
          replyExcerpt: n.replySummary,
          statusReason: n.statusReason,
          startedAt: n.startedAt ? Date.parse(n.startedAt) || ssTs : ssTs,
          completedAt: n.completedAt ? Date.parse(n.completedAt) || undefined : undefined,
        };
      });

      const synthRec: SquadDispatchRunRecord = {
        key: `reconciled_${room.id}_${ssTs || now}`,
        sourceRoomId: room.id,
        groupRoomId: room.id,
        leadPersonaId: ss.leadPersonaId || resolveGroupLeadPersona(room)?.id,
        projectTitle: ss.projectTitle || room.name,
        mainBrief: ss.mainBrief || room.description || room.name,
        phase: ss.phase,
        statusText: "",
        members: synthMembers,
        pausedAtIndex: ss.pausedAtIndex,
        pausedMemberName: ss.pausedMemberName,
        updatedAt: ssTs || now,
      };

      this.reconcileRecordAgainstSubRooms(synthRec, { allowPromotePaused: true });
      this.runsByKey.set(synthRec.key, synthRec);
      this.deps.kernel.saveSquadRun(synthRec);
      this.syncSquadStateToRoom(room.id, synthRec, ss.pendingFollowUps);
    }
  }

  /**
   * Keeps paused/error squad records in sync when a user chats directly inside a member's
   * sub-room (or when a standalone sub-room turn completes/aborts/errors).
   */
  private bindGlobalTurnStatusListener(): void {
    this.deps.activeTurnHub.subscribeGlobalStatus((ev) => {
      if (ev.status !== "completed" && ev.status !== "aborted" && ev.status !== "error") {
        return;
      }
      for (const rec of this.runsByKey.values()) {
        if (!rec.groupRoomId || rec.phase === "done") continue;
        if (this.activeControllersByGroup.has(rec.groupRoomId)) continue;
        const memberIdx = rec.members.findIndex((m) => m.subRoomId === ev.roomId);
        if (memberIdx < 0) continue;

        const member = rec.members[memberIdx];
        const now = Date.now();
        let mutated = false;

        if (ev.status === "completed") {
          const outcome = this.inspectSubRoomLatestOutcome(ev.roomId, member.startedAt || rec.updatedAt);
          if (outcome.outcome === "done") {
            if (member.status === "running") {
              if (member.personaId) {
                this.mirrorMemberReplyToGroupIfMissing(
                  rec.groupRoomId,
                  member.personaId,
                  outcome.content,
                  { kind: "normal", squadMemberTask: member.task },
                );
              }
              rec.members[memberIdx] = {
                ...member,
                status: "done",
                liveText: undefined,
                error: undefined,
                statusReason: undefined,
                replyExcerpt: summarizeReplyExcerpt(outcome.content),
                fullReply: outcome.content,
                completedAt: outcome.createdAtTs,
              };
              this.reconcileRecordAgainstSubRooms(rec);
              mutated = true;
            } else if (member.status === "paused" || member.status === "error") {
              rec.members[memberIdx] = {
                ...member,
                status: "paused",
                error: undefined,
                statusReason: "子会话已产出新回复，可点击继续同步到群",
                replyExcerpt: summarizeReplyExcerpt(outcome.content),
                fullReply: outcome.content,
                completedAt: outcome.createdAtTs,
              };
              if (rec.phase === "error" && rec.pausedAtIndex === memberIdx) {
                rec.phase = "paused";
                rec.statusText = `「${member.personaName}」已在子会话更新结果，可一键带新结果继续`;
              }
              rec.updatedAt = now;
              mutated = true;
            }
          }
        } else if (ev.status === "aborted") {
          if (member.status === "running") {
            rec.members[memberIdx] = {
              ...member,
              status: "paused",
              liveText: undefined,
              statusReason: "已手动停止",
              completedAt: now,
            };
            rec.phase = "paused";
            rec.pausedAtIndex = memberIdx;
            rec.pausedMemberName = member.personaName;
            rec.pausedSubRoomId = ev.roomId;
            rec.updatedAt = now;
            mutated = true;
          }
        } else if (ev.status === "error") {
          if (member.status === "running" || member.status === "paused") {
            const errMsg = ev.error || "执行异常";
            rec.members[memberIdx] = {
              ...member,
              status: "error",
              liveText: undefined,
              error: errMsg,
              statusReason: errMsg,
              completedAt: now,
            };
            rec.phase = "error";
            rec.pausedAtIndex = memberIdx;
            rec.pausedMemberName = member.personaName;
            rec.pausedSubRoomId = ev.roomId;
            rec.statusText = `已在「${member.personaName}」处异常停机：${errMsg}`;
            rec.updatedAt = now;
            mutated = true;
          }
        }

        if (mutated) {
          const updatedRoom = this.persistAndBroadcast(rec);
          if (ev.status === "completed" && member.status === "running" && updatedRoom) {
            this.broadcast({
              type: "squad_messages_updated",
              groupRoomId: rec.groupRoomId,
              room: updatedRoom,
            });
          }
        }
      }
    });
  }

  subscribe(fn: SquadStreamSubscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  subscribeRunningState(fn: () => void): () => void {
    this.runningStateSubscribers.add(fn);
    return () => {
      this.runningStateSubscribers.delete(fn);
    };
  }

  private notifyRunningStateChanged(): void {
    for (const fn of this.runningStateSubscribers) {
      try {
        fn();
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private broadcast(ev: SquadStreamEvent): void {
    for (const fn of this.subscribers) {
      try {
        fn(ev);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  getStateSnapshot(): {
    records: SquadDispatchRunRecord[];
    liveFlows: Record<string, SquadLiveFlowSnapshot>;
  } {
    const records = Array.from(this.runsByKey.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 40)
      .map((r) => ({ ...r, members: r.members.map((m) => ({ ...m })) }));
    const liveFlows: Record<string, SquadLiveFlowSnapshot> = {};
    for (const [groupId, snap] of this.liveSnapshotsByGroup.entries()) {
      liveFlows[groupId] = { ...snap, steps: [...snap.steps] };
    }
    return { records, liveFlows };
  }

  findLatestRecordForRoom(roomId: string): SquadDispatchRunRecord | null {
    if (!roomId) return null;
    let best: SquadDispatchRunRecord | null = null;
    for (const rec of this.runsByKey.values()) {
      const matches =
        rec.groupRoomId === roomId ||
        rec.sourceRoomId === roomId ||
        rec.members.some((m) => m.subRoomId === roomId);
      if (matches && (!best || rec.updatedAt > best.updatedAt)) {
        best = rec;
      }
    }
    return best;
  }

  isGroupRunning(groupRoomId: string): boolean {
    return this.activeControllersByGroup.has(groupRoomId);
  }

  private buildRoomSquadState(
    record: SquadDispatchRunRecord,
    followUps?: string[],
  ): RoomSquadState {
    const effectiveFollowUps =
      followUps !== undefined
        ? followUps
        : record.groupRoomId
          ? this.pendingFollowUpsByGroup.get(record.groupRoomId)
          : undefined;
    return {
      leadPersonaId: record.leadPersonaId,
      projectTitle: record.projectTitle,
      mainBrief: record.mainBrief,
      phase: record.phase,
      pausedAtIndex: record.pausedAtIndex,
      pausedMemberName: record.pausedMemberName,
      ...(effectiveFollowUps && effectiveFollowUps.length > 0
        ? { pendingFollowUps: effectiveFollowUps.slice(-5) }
        : {}),
      nodes: record.members.map((m) => ({
        personaId: m.personaId,
        name: m.personaName,
        role: m.role,
        task: m.task,
        subRoomId: m.subRoomId,
        status: m.status,
        ...(m.replyExcerpt ? { replySummary: m.replyExcerpt.slice(0, 140) } : {}),
        ...(m.statusReason || m.error
          ? { statusReason: (m.statusReason || m.error || "").slice(0, 140) }
          : {}),
        ...(m.startedAt ? { startedAt: new Date(m.startedAt).toISOString() } : {}),
        ...(m.completedAt ? { completedAt: new Date(m.completedAt).toISOString() } : {}),
      })),
      updatedAt: new Date(record.updatedAt || Date.now()).toISOString(),
    };
  }

  private syncSquadStateToRoom(
    groupRoomId: string,
    record: SquadDispatchRunRecord,
    followUps?: string[],
  ): VirtualRoom | undefined {
    try {
      const squadState = this.buildRoomSquadState(record, followUps);
      return this.deps.kernel.updateRoom(groupRoomId, {
        squadState,
        ...(record.leadPersonaId ? { primaryPersonaId: record.leadPersonaId } : {}),
      });
    } catch {
      return undefined;
    }
  }

  private persistAndBroadcast(record: SquadDispatchRunRecord, followUps?: string[]): VirtualRoom | undefined {
    const cloned: SquadDispatchRunRecord = {
      ...record,
      members: record.members.map((m) => ({ ...m })),
    };
    this.runsByKey.set(cloned.key, cloned);
    this.deps.kernel.saveSquadRun(cloned);
    const updatedRoom = cloned.groupRoomId
      ? this.syncSquadStateToRoom(cloned.groupRoomId, cloned, followUps)
      : undefined;
    this.broadcast({
      type: "squad_progress",
      record: cloned,
      room: updatedRoom,
    });
    return updatedRoom;
  }

  private emitLiveFlow(groupRoomId: string, snapshot: SquadLiveFlowSnapshot | null): void {
    if (snapshot) {
      const cloned: SquadLiveFlowSnapshot = {
        ...snapshot,
        steps: [...snapshot.steps],
        ...(snapshot.plan ? { plan: snapshot.plan.map((s) => ({ ...s })) } : {}),
        ...(snapshot.interactivePrompt !== undefined
          ? { interactivePrompt: snapshot.interactivePrompt }
          : {}),
        ...(snapshot.pendingApprovals
          ? { pendingApprovals: snapshot.pendingApprovals.map((a) => ({ ...a })) }
          : {}),
      };
      this.liveSnapshotsByGroup.set(groupRoomId, cloned);
      this.broadcast({
        type: "squad_live_flow",
        groupRoomId,
        snapshot: cloned,
      });
    } else {
      this.liveSnapshotsByGroup.delete(groupRoomId);
      this.broadcast({
        type: "squad_live_flow",
        groupRoomId,
        snapshot: null,
      });
    }
  }

  private registerController(ctrl: ServerSquadController): void {
    this.activeControllersByGroup.set(ctrl.groupRoomId, ctrl);
    for (const subId of ctrl.subRoomIds) {
      this.activeControllersBySubRoom.set(subId, ctrl);
    }
    this.notifyRunningStateChanged();
  }

  private bindSubRoom(ctrl: ServerSquadController, subRoomId: string): void {
    const sub = this.deps.kernel.getRoom(subRoomId);
    if (sub?.subRoomOrigin === "workflow") return;
    ctrl.subRoomIds.add(subRoomId);
    this.activeControllersBySubRoom.set(subRoomId, ctrl);
  }

  private unregisterController(ctrl: ServerSquadController): void {
    if (this.activeControllersByGroup.get(ctrl.groupRoomId) === ctrl) {
      this.activeControllersByGroup.delete(ctrl.groupRoomId);
    }
    if (this.activeControllersByGroup.get(ctrl.sourceRoomId) === ctrl) {
      this.activeControllersByGroup.delete(ctrl.sourceRoomId);
    }
    for (const subId of ctrl.subRoomIds) {
      if (this.activeControllersBySubRoom.get(subId) === ctrl) {
        this.activeControllersBySubRoom.delete(subId);
      }
    }
    this.notifyRunningStateChanged();
  }

  recordFollowUp(groupRoomId: string, followUpText: string): VirtualRoom | null {
    const clean = followUpText.trim();
    if (!clean) return null;
    const room = this.deps.kernel.getRoom(groupRoomId);
    if (!room) return null;
    const existing =
      this.pendingFollowUpsByGroup.get(groupRoomId) ||
      room.squadState?.pendingFollowUps ||
      [];
    const nextFollowUps = [...existing.filter((x) => x !== clean), clean].slice(-5);
    this.pendingFollowUpsByGroup.set(groupRoomId, nextFollowUps);

    const latestRec = this.findLatestRecordForRoom(groupRoomId);
    if (latestRec && latestRec.groupRoomId === groupRoomId) {
      return this.syncSquadStateToRoom(groupRoomId, latestRec, nextFollowUps) || room;
    }
    if (room.squadState) {
      return this.deps.kernel.updateRoom(groupRoomId, {
        squadState: {
          ...room.squadState,
          pendingFollowUps: nextFollowUps,
          updatedAt: new Date().toISOString(),
        },
      });
    }
    return room;
  }

  async stopFlowByRoom(
    roomId: string,
    source: "group" | "member",
    options?: StopSquadOptions,
  ): Promise<{
    stopped: boolean;
    groupRoomId: string | null;
    abortedBackendRoomId: string | null;
    record: SquadDispatchRunRecord | null;
  }> {
    const targetRoom = this.deps.kernel.getRoom(roomId);
    if (targetRoom?.subRoomOrigin === "workflow") {
      return {
        stopped: false,
        groupRoomId: null,
        abortedBackendRoomId: null,
        record: null,
      };
    }
    const ctrl =
      this.activeControllersByGroup.get(roomId) ||
      this.activeControllersBySubRoom.get(roomId) ||
      null;
    if (!ctrl) {
      return {
        stopped: false,
        groupRoomId: null,
        abortedBackendRoomId: null,
        record: null,
      };
    }

    ctrl.stopRequested = true;
    ctrl.stopSource = source;
    ctrl.stoppedRoomId = roomId;

    const backendRoomToAbort = ctrl.activeBackendRoomId;
    const backendRunToAbort = ctrl.activeBackendRunId;
    const abortReason = options?.reason || `squad_stopped_by_${source}`;

    if (!ctrl.flowAbortController.signal.aborted) {
      ctrl.flowAbortController.abort(new Error(abortReason));
    }

    if (backendRoomToAbort) {
      this.deps.engine.abortRoomTurn(backendRoomToAbort, abortReason, {
        keepUserMessage: options?.keepUserMessage,
      });
      const activeRun = this.deps.activeTurnHub.getRunningRun(backendRoomToAbort);
      if (activeRun) {
        this.deps.activeTurnHub.abortRun(activeRun.runId, abortReason);
      }
    }
    if (backendRunToAbort) {
      this.deps.activeTurnHub.abortRun(backendRunToAbort, abortReason);
    }

    if (options?.wait && backendRoomToAbort) {
      const settled = await this.deps.activeTurnHub.waitForRoomSettlement(backendRoomToAbort, 4000);
      if (!settled) {
        this.deps.activeTurnHub.forceAbortRoom(backendRoomToAbort);
      }
    }

    const isEn = (options?.locale || ctrl.locale) === "en";
    const rec = ctrl.record;
    const runningIdx = rec.members.findIndex((m) => m.status === "running");
    const alreadyPausedIdx =
      typeof rec.pausedAtIndex === "number" && rec.pausedAtIndex >= 0
        ? rec.pausedAtIndex
        : rec.members.findIndex((m) => m.status === "paused");
    const pausedIdx =
      runningIdx >= 0
        ? runningIdx
        : alreadyPausedIdx >= 0
          ? alreadyPausedIdx
          : rec.phase === "summarizing"
            ? -1
            : Math.max(0, rec.members.findIndex((m) => m.status === "pending"));

    if (runningIdx >= 0) {
      rec.members[runningIdx] = {
        ...rec.members[runningIdx],
        status: "paused",
        liveText: undefined,
        statusReason: isEn ? "Paused by user" : "已手动停止，可继续或跳过",
        completedAt: Date.now(),
      };
    }
    const pausedMember = pausedIdx >= 0 ? rec.members[pausedIdx] : undefined;
    rec.phase = "paused";
    rec.pausedAtIndex = pausedIdx;
    rec.pausedBy = source;
    rec.pausedSubRoomId =
      source === "member" ? roomId : pausedMember?.subRoomId || rec.activeSubRoomId;
    rec.pausedMemberName = pausedMember?.personaName;
    rec.activeSubRoomId = undefined;
    rec.activeStepIndex = undefined;
    rec.statusText =
      source === "member" && pausedMember
        ? isEn
          ? `Paused at ${pausedMember.personaName} — remaining steps held for your edit`
          : `已在「${pausedMember.personaName}」处暂停，后续角色已原地挂起等待微调`
        : isEn
          ? "Flow paused by user"
          : "流程已暂停，后续步骤已终止";
    rec.updatedAt = Date.now();

    let nextFollowUps: string[] | undefined;
    const cleanFollow = options?.followUpText?.trim();
    if (cleanFollow && ctrl.groupRoomId) {
      const prev = this.pendingFollowUpsByGroup.get(ctrl.groupRoomId) || [];
      nextFollowUps = [...prev.filter((x) => x !== cleanFollow), cleanFollow].slice(-5);
      this.pendingFollowUpsByGroup.set(ctrl.groupRoomId, nextFollowUps);
    }

    this.emitLiveFlow(ctrl.groupRoomId, null);
    if (ctrl.sourceRoomId && ctrl.sourceRoomId !== ctrl.groupRoomId) {
      this.emitLiveFlow(ctrl.sourceRoomId, null);
    }
    this.persistAndBroadcast(rec, nextFollowUps);

    return {
      stopped: true,
      groupRoomId: ctrl.groupRoomId,
      abortedBackendRoomId: backendRoomToAbort,
      record: rec,
    };
  }

  async abandonFlow(groupRoomId: string, locale: AppLocale = "zh-CN"): Promise<void> {
    const isEn = locale === "en";
    await this.stopFlowByRoom(groupRoomId, "group", { reason: "squad_abandoned", locale });
    this.pendingFollowUpsByGroup.delete(groupRoomId);
    for (const rec of this.runsByKey.values()) {
      if (rec.groupRoomId === groupRoomId && (rec.phase === "paused" || rec.phase === "error")) {
        for (let i = 0; i < rec.members.length; i += 1) {
          if (rec.members[i].status === "running") {
            rec.members[i] = {
              ...rec.members[i],
              status: "paused",
              liveText: undefined,
              statusReason: isEn ? "Flow ended by user" : "流程已手动结束",
              completedAt: Date.now(),
            };
          }
        }
        rec.phase = "done";
        rec.pausedAtIndex = undefined;
        rec.pausedBy = undefined;
        rec.pausedSubRoomId = undefined;
        rec.pausedMemberName = undefined;
        rec.activeSubRoomId = undefined;
        rec.activeStepIndex = undefined;
        rec.statusText = isEn ? "Flow ended by user" : "已手动结束本次分派流程";
        rec.updatedAt = Date.now();
        this.persistAndBroadcast(rec, []);
      }
    }
  }

  /**
   * Synchronously performs group assembly + kickoff message persistence, then launches the
   * sequential member dispatch + wrap-up pipeline detached on the backend server.
   */
  async executeDispatch(input: ExecuteSquadRequest): Promise<{
    groupRoom: VirtualRoom;
    record: SquadDispatchRunRecord;
    rooms: VirtualRoom[];
    personas: Persona[];
  }> {
    const locale: AppLocale = input.locale === "en" ? "en" : "zh-CN";
    const isEn = locale === "en";
    const sourceRoom = this.deps.kernel.getRoom(input.sourceRoomId);
    if (!sourceRoom) {
      throw new Error(`Source room not found: ${input.sourceRoomId}`);
    }

    const plan = input.plan;
    const selectedDelegates = Array.isArray(input.selectedDelegates) ? input.selectedDelegates : [];
    const selectedRemovals = Array.isArray(input.selectedRemovals)
      ? input.selectedRemovals
      : plan.removeMembers || [];
    const priorDirectExcerpts = Array.isArray(input.priorDirectExcerpts)
      ? input.priorDirectExcerpts
      : [];

    const prevRecordForGroup =
      sourceRoom.kind === "group" ? this.findLatestRecordForRoom(sourceRoom.id) : null;
    const leadPersona = resolveGroupLeadPersona(
      sourceRoom,
      prevRecordForGroup?.groupRoomId === sourceRoom.id
        ? prevRecordForGroup.leadPersonaId
        : undefined,
    );

    // Only Supervisors (sudo) may initiate group creation or squad task pipelines.
    if (sourceRoom.kind === "direct") {
      if (tierOfRoom(sourceRoom) !== "sudo") {
        throw new Error(
          isEn
            ? "Only managers can create groups or start squad pipelines; regular employees cannot."
            : "只有「主管」才能发起建群派单，普通员工无权建群。",
        );
      }
    } else if (!leadPersona || !isManagerPersona(this.deps.kernel, leadPersona.id)) {
      throw new Error(
        isEn
          ? "Only a manager Lead can run a squad pipeline in a group."
          : "只有「主管」担任主控时才能在群内发起任务脑图派单。",
      );
    }

    // Halt any prior in-flight flow on this room cleanly
    await this.stopFlowByRoom(sourceRoom.id, "group", {
      reason: "superseded_by_new_squad",
      wait: true,
      locale,
    });

    if (sourceRoom.kind === "group") {
      for (const oldRec of this.runsByKey.values()) {
        if (
          oldRec.groupRoomId === sourceRoom.id &&
          (oldRec.phase === "paused" || oldRec.phase === "error") &&
          oldRec.key !== input.recordKey
        ) {
          oldRec.phase = "done";
          oldRec.pausedAtIndex = undefined;
          oldRec.pausedBy = undefined;
          oldRec.pausedSubRoomId = undefined;
          oldRec.pausedMemberName = undefined;
          oldRec.updatedAt = Date.now();
          this.runsByKey.set(oldRec.key, oldRec);
          this.deps.kernel.saveSquadRun(oldRec);
        }
      }
      this.pendingFollowUpsByGroup.delete(sourceRoom.id);
    }

    const isMergeMode =
      sourceRoom.kind === "group" &&
      (plan.mode === "merge" ||
        Boolean(prevRecordForGroup?.groupRoomId === sourceRoom.id) ||
        Boolean(sourceRoom.squadState && sourceRoom.squadState.nodes.length > 0));

    const keepCompletedKeySet = new Set<string>();
    for (const name of plan.keepCompleted || []) {
      const clean = name.trim().toLowerCase();
      if (clean) keepCompletedKeySet.add(clean);
      const base = normalizePersonBaseName(name);
      if (base.length >= 2) keepCompletedKeySet.add(base);
    }
    const delegateMatchKeySet = new Set<string>();
    for (const d of selectedDelegates) {
      delegateMatchKeySet.add(d.name.trim().toLowerCase());
      const base = normalizePersonBaseName(d.name);
      if (base.length >= 2) delegateMatchKeySet.add(base);
    }
    const removalMatchKeySet = new Set<string>();
    for (const r of selectedRemovals) {
      removalMatchKeySet.add(r.name.trim().toLowerCase());
      const base = normalizePersonBaseName(r.name);
      if (base.length >= 2) removalMatchKeySet.add(base);
    }
    const isNameInSet = (name: string, set: Set<string>) => {
      const low = name.trim().toLowerCase();
      if (set.has(low)) return true;
      const base = normalizePersonBaseName(name);
      return base.length >= 2 && set.has(base);
    };

    const preservedDoneMembers: SquadMemberRunState[] = [];
    const preservedKeySet = new Set<string>();
    if (isMergeMode) {
      const priorCandidates: SquadMemberRunState[] =
        prevRecordForGroup && prevRecordForGroup.groupRoomId === sourceRoom.id
          ? prevRecordForGroup.members
          : (sourceRoom.squadState?.nodes || []).map((n) => {
              const matchedP = sourceRoom.personas.find(
                (p) =>
                  (n.personaId && p.id === n.personaId) ||
                  p.name.trim().toLowerCase() === n.name.trim().toLowerCase(),
              );
              return {
                specName: n.name,
                personaId: matchedP?.id || n.personaId,
                personaName: matchedP?.name || n.name,
                personaAvatar: matchedP?.avatar || createRandomPixelAvatar(n.name),
                role: n.role,
                task: n.task,
                subRoomId: n.subRoomId,
                status: n.status,
                replyExcerpt: n.replySummary,
              };
            });

      for (const prevM of priorCandidates) {
        if (prevM.status !== "done") continue;
        if (isNameInSet(prevM.personaName, removalMatchKeySet)) continue;
        const explicitlyKept = isNameInSet(prevM.personaName, keepCompletedKeySet);
        if (!explicitlyKept && isNameInSet(prevM.personaName, delegateMatchKeySet)) continue;
        preservedDoneMembers.push({
          ...prevM,
          status: "done",
          liveText: undefined,
        });
        preservedKeySet.add(prevM.personaName.trim().toLowerCase());
        const base = normalizePersonBaseName(prevM.personaName);
        if (base.length >= 2) preservedKeySet.add(base);
      }
    }

    const leadBaseName = leadPersona ? normalizePersonBaseName(leadPersona.name) : "";
    const leadFullLower = leadPersona ? leadPersona.name.trim().toLowerCase() : "";
    const isSelfLeadSpec = (name: string): boolean => {
      if (!leadPersona) return false;
      const clean = name.trim().toLowerCase();
      if (clean === leadFullLower) return true;
      const base = normalizePersonBaseName(name);
      return Boolean(base && leadBaseName && base === leadBaseName);
    };

    const rawEffectiveDelegates = selectedDelegates.filter(
      (d) => !isNameInSet(d.name, preservedKeySet),
    );
    const nonSelfDelegates = rawEffectiveDelegates.filter((d) => !isSelfLeadSpec(d.name));
    const effectiveSelectedDelegates =
      sourceRoom.kind === "group" && nonSelfDelegates.length > 0
        ? nonSelfDelegates
        : rawEffectiveDelegates;
    const incomingDelegateMembers: SquadMemberRunState[] = effectiveSelectedDelegates.map((d) => ({
      specName: d.name,
      personaName: d.name,
      personaAvatar: d.avatar || createRandomPixelAvatar(d.name),
      role: d.role,
      task: d.task,
      ...(Array.isArray(d.dependsOn) && d.dependsOn.length > 0 ? { dependsOn: d.dependsOn } : {}),
      status: "pending",
    }));

    const record: SquadDispatchRunRecord = {
      key: input.recordKey,
      sourceRoomId: sourceRoom.id,
      groupRoomId: sourceRoom.kind === "group" ? sourceRoom.id : undefined,
      leadPersonaId: leadPersona?.id,
      projectTitle: plan.projectTitle,
      mainBrief: plan.mainBrief,
      phase: "assembling",
      statusText: isMergeMode
        ? isEn
          ? "Updating Task Map & merging tasks…"
          : "正在合并新需求并更新任务脑图…"
        : isEn
          ? "Setting up the group…"
          : "正在安排群成员…",
      members: [...preservedDoneMembers, ...incomingDelegateMembers],
      removedMembers: selectedRemovals.length > 0 ? [...selectedRemovals] : undefined,
      updatedAt: Date.now(),
    };

    const existingPersonas = this.deps.kernel.listPersonas();
    let latestPersonas = [...existingPersonas];
    const resolvedPersonas: Array<Persona | undefined> = preservedDoneMembers.map((pm) =>
      latestPersonas.find(
        (p) =>
          (pm.personaId && p.id === pm.personaId) ||
          p.name.trim().toLowerCase() === pm.personaName.trim().toLowerCase(),
      ),
    );
    const newlyResolvedDelegates: Persona[] = [];

    // Step 1: Reuse existing matching persona or create ephemeral squad delegate (inContacts: false)
    const delegateOffset = preservedDoneMembers.length;
    for (let i = 0; i < effectiveSelectedDelegates.length; i += 1) {
      const spec = effectiveSelectedDelegates[i];
      const memberIdx = delegateOffset + i;
      const baseTarget = normalizePersonBaseName(spec.name);
      const matchFn = (p: Persona) =>
        p.profileInitialized !== false &&
        p.id !== leadPersona?.id &&
        !p.id.startsWith("persona_host_") &&
        (p.name.trim().toLowerCase() === spec.name.trim().toLowerCase() ||
          (baseTarget.length >= 1 && normalizePersonBaseName(p.name) === baseTarget));
      const existing = sourceRoom.personas.find(matchFn) || latestPersonas.find(matchFn);

      if (existing && isManagerPersona(this.deps.kernel, existing.id)) {
        throw new Error(
          isEn
            ? `Cannot assign fellow manager "${existing.name}" as a squad pipeline delegate. Use a peer group (@ or tedcub-review) instead.`
            : `不能将另一位「主管」（${existing.name}）拉入任务流水线节点派单；主管之间请使用平等会商群或直接 @ 协作。`,
        );
      }

      if (existing) {
        resolvedPersonas.push(existing);
        newlyResolvedDelegates.push(existing);
        record.members[memberIdx] = {
          ...record.members[memberIdx],
          personaId: existing.id,
          personaName: existing.name,
          personaAvatar: existing.avatar,
          role: existing.role || spec.role,
        };
      } else {
        const avatar = spec.avatar || createRandomPixelAvatar(spec.name);
        const systemPrompt = isEn
          ? [
              `You are "${spec.name}", specializing in: ${spec.role}.`,
              spec.bio ? `Scope: ${spec.bio}` : "",
              "You are replying inside a team group chat. Speak naturally in first person as a helpful teammate, give a clear and actionable answer to your assigned task in 3-6 concise bullet points, and do not spawn sub-agents or ask recursive questions.",
              SQUAD_DELEGATE_MARKER,
            ]
              .filter(Boolean)
              .join("\n")
          : [
              `你是「${spec.name}」，负责：${spec.role}。`,
              spec.bio ? `分工边界：${spec.bio}` : "",
              "你在团队群聊里直接向大家汇报：像真人搭档一样自然简洁地说明你负责部分的结论与建议（3～6 条要点即可），不要堆技术术语，也不要继续拉新人或互相拉扯。",
              SQUAD_DELEGATE_MARKER,
            ]
              .filter(Boolean)
              .join("\n");

        const created = this.deps.kernel.createPersona({
          name: spec.name,
          avatar,
          role: spec.role.slice(0, 24),
          bio: spec.bio || spec.role,
          systemPrompt,
          inContacts: false,
        });
        latestPersonas = [...latestPersonas, created];
        resolvedPersonas.push(created);
        newlyResolvedDelegates.push(created);
        record.members[memberIdx] = {
          ...record.members[memberIdx],
          personaId: created.id,
          personaName: created.name,
          personaAvatar: created.avatar,
        };
      }
    }

    // Step 2: Assemble or update the Group room
    let groupRoom: VirtualRoom;
    const createdFreshGroup = sourceRoom.kind !== "group";
    const actuallyRemoved: SquadRemoveSpec[] = [];

    if (sourceRoom.kind === "group") {
      groupRoom = sourceRoom;
      for (const p of newlyResolvedDelegates) {
        if (!groupRoom.personas.some((m) => m.id === p.id)) {
          const addRes = this.deps.kernel.addOrMergePersonaIntoRoom(groupRoom.id, p.id);
          groupRoom = addRes.room;
        }
      }
      for (const rem of selectedRemovals) {
        const remBase = normalizePersonBaseName(rem.name);
        const match = groupRoom.personas.find(
          (m) =>
            m.id !== leadPersona?.id &&
            (m.name.trim().toLowerCase() === rem.name.trim().toLowerCase() ||
              (remBase.length >= 1 && normalizePersonBaseName(m.name) === remBase)),
        );
        if (match && groupRoom.personas.length > 1) {
          groupRoom = this.deps.kernel.removePersonaFromGroup(groupRoom.id, match.id);
          actuallyRemoved.push({ name: match.name, reason: rem.reason });
        }
      }
      groupRoom = this.deps.kernel.updateRoom(groupRoom.id, {
        ...(plan.mainBrief ? { sharedBrief: plan.mainBrief, goal: plan.mainBrief } : {}),
        ...(leadPersona?.id ? { primaryPersonaId: leadPersona.id } : {}),
      });
    } else {
      const memberIds = [
        ...(leadPersona ? [leadPersona.id] : []),
        ...newlyResolvedDelegates.map((p) => p.id),
      ];
      const inheritedAuthState = sourceRoom.authState
        ? {
            preset: sourceRoom.authState.preset,
            ...(sourceRoom.authState.capabilities
              ? {
                  capabilities: {
                    ...sourceRoom.authState.capabilities,
                    orchestrate: "deny" as const,
                  },
                }
              : {}),
            ...(sourceRoom.authState.allowedDirectories
              ? { allowedDirectories: [...sourceRoom.authState.allowedDirectories] }
              : {}),
            autoBindFocusDir: sourceRoom.authState.autoBindFocusDir,
            updatedAt: new Date().toISOString(),
          }
        : undefined;
      groupRoom = this.deps.kernel.createGroupFromPersonas({
        name: plan.projectTitle,
        goal: plan.mainBrief,
        leadPersonaId: leadPersona?.id,
        personaIds: memberIds,
        ...(inheritedAuthState ? { authState: inheritedAuthState } : {}),
      });
      groupRoom = this.deps.kernel.updateRoom(groupRoom.id, {
        sharedBrief: plan.mainBrief,
        primaryPersonaId: leadPersona?.id,
        ...(sourceRoom.preventSleep ? { preventSleep: true } : {}),
      });
      if (sourceRoom.preventSleep) {
        try {
          this.deps.kernel.updateRoom(sourceRoom.id, { preventSleep: false });
        } catch {
          // ignore if source room was concurrently removed
        }
      }
    }

    // Step 2.5: Seed origin card + user request + Lead kickoff announcement
    if (createdFreshGroup && priorDirectExcerpts.length > 0) {
      const leadLabel = leadPersona?.name || sourceRoom.name;
      const firstUserExcerpt =
        priorDirectExcerpts.find((e) => e.role === "user")?.content.trim() ||
        priorDirectExcerpts[0].content.trim();
      const firstPreview =
        firstUserExcerpt.length > 72 ? `${firstUserExcerpt.slice(0, 72)}…` : firstUserExcerpt;
      const originContent = isEn
        ? `Earlier 1-on-1 context with ${leadLabel} (${priorDirectExcerpts.length} messages) · Earliest request: "${firstPreview}"`
        : `前期与「${leadLabel}」的单聊脉络（共 ${priorDirectExcerpts.length} 条）· 最早提问：「${firstPreview}」`;
      const originRec = this.deps.kernel.recordRoomMessage(groupRoom.id, {
        role: "system",
        content: originContent,
        meta: {
          kind: "group_origin_context",
          originContext: {
            sourceRoomId: sourceRoom.id,
            leadPersonaId: leadPersona?.id,
            leadPersonaName: leadLabel,
            totalTurns: priorDirectExcerpts.length,
            excerpts: priorDirectExcerpts,
          },
        },
      });
      groupRoom = originRec.room;
    }

    if (createdFreshGroup && input.originalUserMessage?.trim()) {
      const userRec = this.deps.kernel.recordRoomMessage(groupRoom.id, {
        role: "user",
        content: input.originalUserMessage.trim(),
      });
      groupRoom = userRec.room;
    }

    if (leadPersona) {
      const kickoffParts: string[] = [];
      if (actuallyRemoved.length > 0) {
        const rmList = actuallyRemoved
          .map((r) => (r.reason ? (isEn ? `${r.name} (${r.reason})` : `${r.name}（${r.reason}）`) : r.name))
          .join(isEn ? ", " : "、");
        kickoffParts.push(
          isEn
            ? `Updated team roster — removed ${rmList} (their direct chats remain available outside the group).`
            : `已调整群成员：将 ${rmList} 移出本群（对应单聊历史仍完整保留在外部）。`,
        );
      }
      if (newlyResolvedDelegates.length > 0) {
        const assignLines = newlyResolvedDelegates.map((p, idx) => {
          const task = effectiveSelectedDelegates[idx]?.task || p.role;
          return isEn ? `- **@${p.name}**: ${task}` : `- **@${p.name}**：${task}`;
        });
        const keptLine =
          isMergeMode && preservedDoneMembers.length > 0
            ? isEn
              ? `\n> Kept completed outputs from: ${preservedDoneMembers.map((m) => m.personaName).join(", ")}.`
              : `\n> 已保留已完成成果：${preservedDoneMembers.map((m) => m.personaName).join("、")}（无需重跑）。`
            : "";
        kickoffParts.push(
          isEn
            ? [
                createdFreshGroup
                  ? `Got it! For "${plan.projectTitle}", I've brought the team together:`
                  : isMergeMode
                    ? "Merged your update into the active Task Map — resuming affected steps:"
                    : "Got it! Here's the updated assignment:",
                ...assignLines,
                keptLine,
                createdFreshGroup && input.hadEarlierDirectHistory
                  ? `\n> Note: Our earlier 1-on-1 conversation is preserved in ${leadPersona.name}'s direct chat.`
                  : "",
              ]
                .filter(Boolean)
                .join("\n")
            : [
                createdFreshGroup
                  ? `收到！围绕「${plan.projectTitle}」，我先把大家拉进群分一下工：`
                  : isMergeMode
                    ? "已把新增需求合并到主任务并更新任务脑图，按新节点继续推进："
                    : "好的，我来安排一下接下来的分工：",
                ...assignLines,
                keptLine,
                createdFreshGroup && input.hadEarlierDirectHistory
                  ? `\n> 前情提示：我们刚才在单聊里的完整历史沟通已保留在「${leadPersona.name}」的私聊窗中（点我头像或右侧任务脑图随时回看）。`
                  : "",
              ]
                .filter(Boolean)
                .join("\n"),
        );
      }
      if (kickoffParts.length > 0) {
        const leadRec = this.deps.kernel.recordRoomMessage(groupRoom.id, {
          role: "assistant",
          personaId: leadPersona.id,
          content: kickoffParts.join("\n\n"),
        });
        groupRoom = leadRec.room;
      }
    }

    const memberRoomsMap = this.deps.kernel.getGroupMemberDirectRooms(groupRoom.id);
    for (let i = 0; i < record.members.length; i += 1) {
      const m = record.members[i];
      const p = resolvedPersonas[i];
      const candidateSub = (p && memberRoomsMap[p.id]) || (m.personaId ? memberRoomsMap[m.personaId] : undefined);
      const sub = candidateSub && candidateSub.subRoomOrigin !== "workflow" ? candidateSub : undefined;
      if (sub) {
        record.members[i] = { ...m, subRoomId: sub.id };
      }
    }

    const firstPendingIdx = record.members.findIndex((m) => m.status === "pending");
    const hasPendingDelegates = firstPendingIdx >= 0;

    record.groupRoomId = groupRoom.id;
    record.removedMembers = actuallyRemoved.length > 0 ? actuallyRemoved : undefined;
    record.phase = hasPendingDelegates ? "dispatching" : "done";
    record.statusText = hasPendingDelegates
      ? isMergeMode
        ? isEn
          ? `Task Map updated — ${newlyResolvedDelegates.length} member(s) resuming…`
          : `任务脑图已更新，${newlyResolvedDelegates.length} 位成员接棒推进…`
        : isEn
          ? `Team ready — ${newlyResolvedDelegates.length} member(s) working…`
          : `群已建好，${newlyResolvedDelegates.length} 位成员开始干活…`
      : isEn
        ? "Team updated"
        : "群成员已更新";
    record.updatedAt = Date.now();
    const syncedGroup = this.persistAndBroadcast(record) || groupRoom;
    this.broadcast({ type: "squad_messages_updated", groupRoomId: syncedGroup.id, room: syncedGroup });

    if (hasPendingDelegates) {
      const flowAbortController = new AbortController();
      const ctrl: ServerSquadController = {
        recordKey: record.key,
        sourceRoomId: sourceRoom.id,
        groupRoomId: syncedGroup.id,
        subRoomIds: new Set<string>(),
        flowAbortController,
        activeBackendRoomId: null,
        activeBackendRunId: null,
        stopRequested: false,
        stopSource: null,
        stoppedRoomId: null,
        record,
        locale,
      };
      this.registerController(ctrl);

      const firstSpeaker = resolvedPersonas[firstPendingIdx] || leadPersona || null;
      this.emitLiveFlow(syncedGroup.id, {
        recordKey: record.key,
        groupRoomId: syncedGroup.id,
        phase: "dispatching",
        activeBackendRoomId: syncedGroup.id,
        speaker: firstSpeaker,
        stepIndex: firstPendingIdx,
        totalMembers: record.members.length,
        badgeText: isEn
          ? `Step ${firstPendingIdx + 1}/${record.members.length} · ${record.members[firstPendingIdx]?.role || ""}`
          : `第 ${firstPendingIdx + 1}/${record.members.length} 棒 · ${record.members[firstPendingIdx]?.role || ""}`,
        liveText: "",
        steps: [
          {
            id: "squad_preparing_first",
            kind: "thinking",
            title: isEn
              ? `Handing off to ${firstSpeaker?.name || "member"}…`
              : `正在交棒给 ${firstSpeaker?.name || "成员"}…`,
            state: "active",
          },
        ],
        startedAt: Date.now(),
      });

      // Detach pipeline execution on the backend server — completely immune to browser refreshes!
      void this.runPipelineSteps({
        ctrl,
        groupRoom: syncedGroup,
        leadPersona: leadPersona || undefined,
        resolvedPersonas,
        memberRoomsMap,
        startIndex: firstPendingIdx,
      });
    } else {
      this.emitLiveFlow(syncedGroup.id, null);
    }

    return {
      groupRoom: syncedGroup,
      record: { ...record, members: record.members.map((m) => ({ ...m })) },
      rooms: this.deps.kernel.listRooms(),
      personas: this.deps.kernel.listPersonas(),
    };
  }

  async resumeFlow(input: ResumeSquadRequest): Promise<{
    groupRoom: VirtualRoom;
    record: SquadDispatchRunRecord;
    rooms: VirtualRoom[];
    personas: Persona[];
  } | null> {
    const locale: AppLocale = input.locale === "en" ? "en" : "zh-CN";
    const isEn = locale === "en";
    const record = this.runsByKey.get(input.recordKey) || this.deps.kernel.loadSquadRun(input.recordKey);
    if (!record || (record.phase !== "paused" && record.phase !== "error") || !record.groupRoomId) {
      return null;
    }

    const groupRoom = this.deps.kernel.getRoom(record.groupRoomId);
    if (!groupRoom) return null;

    const latestPersonas = this.deps.kernel.listPersonas();
    const leadPersona = resolveGroupLeadPersona(groupRoom, record.leadPersonaId) || undefined;
    const memberRoomsMap = this.deps.kernel.getGroupMemberDirectRooms(groupRoom.id);

    const pausedIdx = record.pausedAtIndex ?? 0;
    let startIndex = pausedIdx;
    let updatedGroupRoom = groupRoom;

    if (pausedIdx >= 0 && pausedIdx < record.members.length) {
      const pausedMember = record.members[pausedIdx];
      const memberPersona =
        latestPersonas.find((p) => p.id === pausedMember.personaId) ||
        groupRoom.personas.find((p) => p.id === pausedMember.personaId);
      const subRoomId =
        pausedMember.subRoomId || (memberPersona ? memberRoomsMap[memberPersona.id]?.id : undefined);

      if (input.mode === "skip_current") {
        record.members[pausedIdx] = {
          ...pausedMember,
          status: "skipped",
          liveText: undefined,
          error: undefined,
          statusReason: isEn ? "Skipped by user" : "已由用户跳过",
          completedAt: Date.now(),
        };
        startIndex = pausedIdx + 1;
        record.updatedAt = Date.now();
        updatedGroupRoom = this.persistAndBroadcast(record) || updatedGroupRoom;
      } else if (input.mode === "with_latest") {
        // Only adopt a sub-room reply if this node was explicitly paused (meaning it already ran
        // or the user edited it in its sub-room) AND there is a genuine non-aborted reply after
        // the dispatch prompt. Pending or errored nodes simply execute fresh from `pausedIdx`.
        const outcome =
          pausedMember.status === "paused" && subRoomId && memberPersona
            ? this.inspectSubRoomLatestOutcome(subRoomId, pausedMember.startedAt || record.updatedAt)
            : ({ outcome: "none" } as const);
        if (outcome.outcome === "done" && memberPersona) {
          const mirrorRes = this.mirrorMemberReplyToGroupIfMissing(
            updatedGroupRoom.id,
            memberPersona.id,
            outcome.content,
            { kind: "normal", squadMemberTask: pausedMember.task },
          );
          if (mirrorRes.room) {
            updatedGroupRoom = mirrorRes.room;
          }
          record.members[pausedIdx] = {
            ...pausedMember,
            status: "done",
            liveText: undefined,
            error: undefined,
            statusReason: undefined,
            replyExcerpt: summarizeReplyExcerpt(outcome.content),
            fullReply: outcome.content,
            completedAt: outcome.createdAtTs,
          };
          startIndex = pausedIdx + 1;
          record.updatedAt = Date.now();
          updatedGroupRoom = this.persistAndBroadcast(record) || updatedGroupRoom;
          this.broadcast({
            type: "squad_messages_updated",
            groupRoomId: updatedGroupRoom.id,
            room: updatedGroupRoom,
          });
        } else {
          record.members[pausedIdx] = {
            ...pausedMember,
            status: "pending",
            liveText: undefined,
            error: undefined,
            statusReason: undefined,
          };
          startIndex = pausedIdx;
        }
      }
    } else if (pausedIdx === -1) {
      startIndex = record.members.length;
    }

    const hasRemaining = record.members
      .slice(Math.max(0, startIndex))
      .some((m) => m.status === "pending" || m.status === "paused" || m.status === "error");
    const hasDelivered = record.members.some(
      (m) => m.status === "done" && Boolean((m.fullReply || m.replyExcerpt || "").trim()),
    );

    if (!hasRemaining && !hasDelivered) {
      record.phase = "done";
      record.pausedAtIndex = undefined;
      record.pausedBy = undefined;
      record.pausedSubRoomId = undefined;
      record.pausedMemberName = undefined;
      record.statusText = isEn ? "Flow ended" : "流程已结束";
      record.updatedAt = Date.now();
      updatedGroupRoom = this.persistAndBroadcast(record) || updatedGroupRoom;
      return {
        groupRoom: updatedGroupRoom,
        record: { ...record, members: record.members.map((m) => ({ ...m })) },
        rooms: this.deps.kernel.listRooms(),
        personas: this.deps.kernel.listPersonas(),
      };
    }

    const resolvedPersonas = record.members.map(
      (m) =>
        latestPersonas.find((p) => p.id === m.personaId) ||
        updatedGroupRoom.personas.find((p) => p.id === m.personaId),
    );

    const flowAbortController = new AbortController();
    const ctrl: ServerSquadController = {
      recordKey: record.key,
      sourceRoomId: record.sourceRoomId,
      groupRoomId: updatedGroupRoom.id,
      subRoomIds: new Set<string>(),
      flowAbortController,
      activeBackendRoomId: null,
      activeBackendRunId: null,
      stopRequested: false,
      stopSource: null,
      stoppedRoomId: null,
      record,
      locale,
    };
    this.registerController(ctrl);

    void this.runPipelineSteps({
      ctrl,
      groupRoom: updatedGroupRoom,
      leadPersona,
      resolvedPersonas,
      memberRoomsMap,
      startIndex,
    });

    return {
      groupRoom: updatedGroupRoom,
      record: { ...record, members: record.members.map((m) => ({ ...m })) },
      rooms: this.deps.kernel.listRooms(),
      personas: this.deps.kernel.listPersonas(),
    };
  }

  private async runPipelineSteps(params: {
    ctrl: ServerSquadController;
    groupRoom: VirtualRoom;
    leadPersona?: Persona;
    resolvedPersonas: Array<Persona | undefined>;
    memberRoomsMap: Record<string, VirtualRoom>;
    startIndex: number;
  }): Promise<SquadDispatchRunRecord> {
    const { ctrl, resolvedPersonas, memberRoomsMap } = params;
    const isEn = ctrl.locale === "en";
    const record = ctrl.record;
    let groupRoom = params.groupRoom;
    const leadPersona = params.leadPersona;
    const totalMembers = record.members.length;

    const isStopped = () => ctrl.stopRequested || ctrl.flowAbortController.signal.aborted;

    const markPausedAt = (
      idx: number,
      source: "group" | "member",
      pausedSubRoomId?: string,
    ): SquadDispatchRunRecord => {
      if (idx >= 0 && record.members[idx] && record.members[idx].status === "running") {
        record.members[idx] = {
          ...record.members[idx],
          status: "paused",
          liveText: undefined,
          statusReason:
            source === "member"
              ? isEn
                ? "Paused in member chat for adjustment"
                : "已在单独会话暂停等待微调"
              : isEn
                ? "Paused by user"
                : "已手动暂停，可继续或跳过",
          completedAt: Date.now(),
        };
      }
      const pausedMember = idx >= 0 ? record.members[idx] : undefined;
      record.phase = "paused";
      record.pausedAtIndex = idx;
      record.pausedBy = source;
      record.pausedSubRoomId =
        pausedSubRoomId || pausedMember?.subRoomId || record.pausedSubRoomId;
      record.pausedMemberName = pausedMember?.personaName;
      record.activeSubRoomId = undefined;
      record.activeStepIndex = undefined;
      record.statusText =
        source === "member" && pausedMember
          ? isEn
            ? `Paused at ${pausedMember.personaName} — remaining steps held for your edit`
            : `已在「${pausedMember.personaName}」处暂停，后续角色已原地挂起等待微调`
          : isEn
            ? "Flow paused — remaining steps cancelled"
            : "流程已暂停，后续步骤已终止";
      record.updatedAt = Date.now();
      this.emitLiveFlow(groupRoom.id, null);
      this.persistAndBroadcast(record);
      return record;
    };

    try {
      for (let i = 0; i < totalMembers; i += 1) {
        const m = record.members[i];
        const p = resolvedPersonas[i];
        const sub = (p && memberRoomsMap[p.id]) || (m.personaId ? memberRoomsMap[m.personaId] : undefined);
        if (sub) {
          record.members[i] = { ...m, subRoomId: sub.id };
          this.bindSubRoom(ctrl, sub.id);
        } else if (m.subRoomId) {
          this.bindSubRoom(ctrl, m.subRoomId);
        }
      }

      if (params.startIndex >= 0) {
        record.phase = "dispatching";
        record.pausedAtIndex = undefined;
        record.pausedBy = undefined;
        record.pausedSubRoomId = undefined;
        record.pausedMemberName = undefined;

        const runOneMemberAt = async (
          i: number,
        ): Promise<{ halted: boolean; resultRecord?: SquadDispatchRunRecord }> => {
          if (isStopped()) {
            return {
              halted: true,
              resultRecord: markPausedAt(i, ctrl.stopSource || "group", ctrl.stoppedRoomId || undefined),
            };
          }

          const mState = record.members[i];
          if (mState.status === "done" || mState.status === "skipped") {
            return { halted: false };
          }

          const latestPersonas = this.deps.kernel.listPersonas();
          const p =
            resolvedPersonas[i] ||
            latestPersonas.find((item) => item.id === mState.personaId) ||
            groupRoom.personas.find((item) => item.id === mState.personaId);
          let subRoomId =
            mState.subRoomId || (p ? memberRoomsMap[p.id]?.id : undefined);

          if (p) {
            const existingSub = subRoomId ? this.deps.kernel.getRoom(subRoomId) : undefined;
            if (!existingSub || existingSub.archived || existingSub.subRoomOrigin === "workflow") {
              const reactivated = this.deps.kernel.ensureDirectRoomForPersona(p.id, groupRoom.id);
              subRoomId = reactivated.id;
              memberRoomsMap[p.id] = reactivated;
              record.members[i] = { ...record.members[i], subRoomId };
            }
          }

          const isBlockedManagerTarget = Boolean(subRoomId && tierOf(this.deps.kernel, subRoomId) === "sudo");
          if (!p || !subRoomId || isBlockedManagerTarget) {
            const errMsg = isBlockedManagerTarget
              ? isEn
                ? "Cannot dispatch to another manager room as a squad node"
                : "不能唤醒其他主管房间作为任务流水线节点"
              : isEn
                ? "Member workspace unavailable"
                : "未找到该成员的工作会话";
            record.members[i] = {
              ...mState,
              status: "error",
              liveText: undefined,
              error: errMsg,
              statusReason: errMsg,
              completedAt: Date.now(),
            };
            record.phase = "error";
            record.pausedAtIndex = i;
            record.pausedBy = "group";
            record.pausedMemberName = mState.personaName;
            record.pausedSubRoomId = subRoomId;
            record.activeSubRoomId = undefined;
            record.activeStepIndex = undefined;
            record.statusText = isEn
              ? `Halted at ${mState.personaName}: ${errMsg}`
              : `已在「${mState.personaName}」处异常停机：${errMsg}`;
            record.updatedAt = Date.now();
            this.emitLiveFlow(groupRoom.id, null);
            this.persistAndBroadcast(record);
            return { halted: true, resultRecord: record };
          }

          this.bindSubRoom(ctrl, subRoomId);

          const stepRunId = createFlowRunId("sq");
          ctrl.activeBackendRoomId = subRoomId;
          ctrl.activeBackendRunId = stepRunId;

          const stepStartedAt = Date.now();
          let liveSteps: ExecutionStep[] = [
            {
              id: `squad_boot_${p.id}`,
              kind: "thinking",
              title: isEn
                ? `${p.name} received task (${i + 1}/${totalMembers})`
                : `${p.name} 已接棒，正在进入思考 (${i + 1}/${totalMembers})`,
              state: "active",
            },
          ];

          record.members[i] = {
            ...mState,
            personaId: p.id,
            subRoomId,
            status: "running",
            liveText: "",
            error: undefined,
            statusReason: undefined,
            startedAt: stepStartedAt,
            completedAt: undefined,
          };
          record.activeSubRoomId = subRoomId;
          record.activeStepIndex = i;
          record.statusText = isEn
            ? `${p.name} is working (${i + 1}/${totalMembers})…`
            : `${p.name} 正在处理 (${i + 1}/${totalMembers})…`;
          record.updatedAt = Date.now();
          this.persistAndBroadcast(record);

          const badgeText = isEn
            ? `Step ${i + 1}/${totalMembers} · ${mState.role}`
            : `第 ${i + 1}/${totalMembers} 棒 · ${mState.role}`;

          this.emitLiveFlow(groupRoom.id, {
            recordKey: record.key,
            groupRoomId: groupRoom.id,
            phase: "dispatching",
            activeBackendRoomId: subRoomId,
            activeRunId: stepRunId,
            speaker: p,
            stepIndex: i,
            totalMembers,
            badgeText,
            liveText: "",
            steps: liveSteps,
            startedAt: stepStartedAt,
          });

          const latestGroupSnap = this.deps.kernel.getRoom(groupRoom.id) || groupRoom;
          const inheritedAssetMap = new Map<string, string>();
          let inheritedProjectRoot = "";
          for (const a of latestGroupSnap.assets || []) {
            if (a.location && !inheritedAssetMap.has(a.location)) {
              inheritedAssetMap.set(a.location, a.label);
              if (!inheritedProjectRoot) {
                inheritedProjectRoot = inferProjectRootFromLocation(a.location, a.kind);
              }
            }
          }
          const leadRoom = leadPersona ? memberRoomsMap[leadPersona.id] : undefined;
          if (leadRoom?.assets) {
            for (const a of leadRoom.assets) {
              if (a.location && !inheritedAssetMap.has(a.location)) {
                inheritedAssetMap.set(a.location, a.label);
                if (!inheritedProjectRoot) {
                  inheritedProjectRoot = inferProjectRootFromLocation(a.location, a.kind);
                }
              }
            }
          }
          const isRealDecision = (d?: string) =>
            Boolean(d && d.trim() && !/^初始化协作群，采用 SOP 外置状态/.test(d.trim()));
          const inheritedDecision = isRealDecision(latestGroupSnap.runState?.lastDecision)
            ? latestGroupSnap.runState.lastDecision.trim()
            : leadRoom && isRealDecision(leadRoom.runState?.lastDecision)
              ? leadRoom.runState.lastDecision.trim()
              : "";
          const inheritedAssetLines = Array.from(inheritedAssetMap.entries())
            .slice(-8)
            .map(([loc, label]) => `  - ${label}: ${loc}`);

          const subPrompt = isEn
            ? [
                `[Task Dispatch · ${record.projectTitle}]`,
                `Main goal: ${record.mainBrief}`,
                ...(inheritedProjectRoot ? [`Active project root: ${inheritedProjectRoot}`] : []),
                ...(inheritedDecision ? [`Confirmed decision: ${inheritedDecision}`] : []),
                `Your assigned task: ${mState.task}`,
                ...(inheritedAssetLines.length > 0
                  ? ["Inherited absolute file/folder paths (access directly without scanning disk):", ...inheritedAssetLines]
                  : []),
                "Delivery contract (save output tokens): Complete and verify all disk outputs BEFORE replying (never claim done while a render/build is still running). Reply concisely (< 120 words, no filler greetings or restating background) with 3 bullets: (1) Exact file paths produced, (2) Verification result, (3) Blockers/risks if any.",
              ].join("\n")
            : [
                `[主线派单 · ${record.projectTitle}]`,
                `主任务背景：${record.mainBrief}`,
                ...(inheritedProjectRoot ? [`活跃项目根目录：${inheritedProjectRoot}`] : []),
                ...(inheritedDecision ? [`主线已确认决策：${inheritedDecision}`] : []),
                `分配给你的任务：${mState.task}`,
                ...(inheritedAssetLines.length > 0
                  ? ["主线已定位文件/目录绝对路径（可直接访问，严禁再全盘 find）：", ...inheritedAssetLines]
                  : []),
                "【极简结构化交付单（严控输出长度、禁止口头假完工）】请务必等命令/渲染真正执行完并核验落盘后再回复；回复控制在 200 字以内，省去客套寒暄与重复背景，只给 3 项硬结果：1）产出文件绝对路径；2）实测校验结果；3）未完成项或风险（无则写无）。由群主控统一向用户做通俗汇总。",
              ].join("\n");

          let accumulated = "";
          let finalReply = "";
          let stepAborted = false;
          let receivedDone = false;
          let stepTimedOut = false;
          let stepErrorMsg: string | undefined;
          let stepInteractivePrompt: InteractivePromptPayload | undefined;
          let livePlan: TaskPlanStep[] = [];
          let liveInteractivePrompt: InteractivePromptPayload | null = null;
          let livePendingApprovals: SquadPendingApprovalSnapshot[] = [];

          const emitMemberLive = () => {
            this.emitLiveFlow(groupRoom.id, {
              recordKey: record.key,
              groupRoomId: groupRoom.id,
              phase: "dispatching",
              activeBackendRoomId: subRoomId,
              activeRunId: run.runId,
              speaker: p,
              stepIndex: i,
              totalMembers,
              badgeText,
              liveText: accumulated,
              steps: liveSteps,
              plan: livePlan.length > 0 ? livePlan : undefined,
              interactivePrompt: liveInteractivePrompt,
              pendingApprovals:
                livePendingApprovals.length > 0 ? livePendingApprovals : undefined,
              startedAt: stepStartedAt,
            });
          };

          const activeModel = this.deps.engine.getActiveModelInfo().model;
          const run = this.deps.activeTurnHub.createRun(
            subRoomId,
            subPrompt,
            undefined,
            activeModel,
            { runId: stepRunId },
          );
          ctrl.activeBackendRunId = run.runId;

          try {
            await this.deps.engine.sendMessage(
              subRoomId,
              subPrompt,
              (ev) => {
                this.deps.activeTurnHub.pushEvent(run, ev);
                if (isStopped()) return;

                if (ev.type === "step_upsert") {
                  const withoutBoot = liveSteps.filter((s) => s.id !== `squad_boot_${p.id}`);
                  liveSteps = upsertStep(withoutBoot, ev.step);
                  emitMemberLive();
                } else if (ev.type === "plan_update") {
                  livePlan = ev.steps.map((s) => ({ ...s }));
                  emitMemberLive();
                } else if (ev.type === "interactive_prompt") {
                  liveInteractivePrompt = ev.prompt;
                  stepInteractivePrompt = ev.prompt;
                  emitMemberLive();
                } else if (ev.type === "permission_request") {
                  const reqSnap: SquadPendingApprovalSnapshot = {
                    requestId: ev.request.requestId,
                    roomId: ev.request.roomId,
                    source: ev.request.source,
                    toolName: ev.request.toolName,
                    capability: ev.request.capability,
                    title: ev.request.title,
                    detail: ev.request.detail,
                    command: ev.request.command,
                    targetPaths: ev.request.targetPaths,
                    reason: ev.request.reason,
                    createdAt: ev.request.createdAt,
                  };
                  const existingIdx = livePendingApprovals.findIndex(
                    (a) => a.requestId === reqSnap.requestId,
                  );
                  if (existingIdx >= 0) {
                    livePendingApprovals[existingIdx] = reqSnap;
                  } else {
                    livePendingApprovals = [...livePendingApprovals, reqSnap];
                  }
                  emitMemberLive();
                } else if (ev.type === "permission_resolved") {
                  livePendingApprovals = livePendingApprovals.filter(
                    (a) => a.requestId !== ev.requestId,
                  );
                  emitMemberLive();
                } else if (ev.type === "delta") {
                  accumulated += ev.text;
                  record.members[i] = {
                    ...record.members[i],
                    liveText: accumulated,
                  };
                  emitMemberLive();
                } else if (ev.type === "aborted") {
                  stepAborted = true;
                } else if (ev.type === "done") {
                  receivedDone = true;
                  finalReply = ev.result.assistantMessage?.content || accumulated;
                  stepTimedOut = Boolean(
                    ev.result.timedOut || ev.result.assistantMessage?.meta?.timedOut,
                  );
                  stepErrorMsg =
                    ev.result.error ||
                    ev.result.assistantMessage?.meta?.error ||
                    ev.result.trace?.error ||
                    undefined;
                  if (ev.result.interactivePrompt) {
                    stepInteractivePrompt = ev.result.interactivePrompt;
                  }
                }
              },
              {
                personaId: p.id,
                groupContextId: groupRoom.id,
                locale: ctrl.locale,
                disabledContextPlugins: ["squad-dispatch"],
                signal: run.abortController.signal,
              },
            );
          } catch (subErr) {
            const msg = (subErr as Error).message || "Member execution failed";
            if (!stepAborted && !isStopped() && !run.abortController.signal.aborted) {
              this.deps.activeTurnHub.failRun(run, msg);
              record.members[i] = {
                ...record.members[i],
                status: "error",
                liveText: undefined,
                error: msg,
                statusReason: msg,
                completedAt: Date.now(),
              };
              record.phase = "error";
              record.pausedAtIndex = i;
              record.pausedBy = "group";
              record.pausedMemberName = p.name;
              record.pausedSubRoomId = subRoomId;
              record.activeSubRoomId = undefined;
              record.activeStepIndex = undefined;
              record.statusText = isEn
                ? `Halted at ${p.name}: ${msg}`
                : `已在「${p.name}」处异常停机：${msg}`;
              record.updatedAt = Date.now();
              this.emitLiveFlow(groupRoom.id, null);
              this.persistAndBroadcast(record);
              return { halted: true, resultRecord: record };
            }
            stepAborted = true;
          } finally {
            this.deps.activeTurnHub.markRunSettled(run);
            if (ctrl.activeBackendRunId === run.runId) {
              ctrl.activeBackendRoomId = null;
              ctrl.activeBackendRunId = null;
            }
          }

          if (stepAborted || isStopped() || run.abortController.signal.aborted) {
            if (stepAborted && !isStopped() && !run.abortController.signal.aborted) {
              const errMsg =
                stepErrorMsg ||
                (isEn
                  ? "Member workspace aborted unexpectedly before replying"
                  : "成员工作会话异常中断，未能接棒执行");
              record.members[i] = {
                ...record.members[i],
                status: "error",
                liveText: undefined,
                error: errMsg,
                statusReason: errMsg,
                completedAt: Date.now(),
              };
              record.phase = "error";
              record.pausedAtIndex = i;
              record.pausedBy = "group";
              record.pausedMemberName = p.name;
              record.pausedSubRoomId = subRoomId;
              record.activeSubRoomId = undefined;
              record.activeStepIndex = undefined;
              record.statusText = isEn
                ? `Halted at ${p.name}: ${errMsg}`
                : `已在「${p.name}」处异常停机：${errMsg}`;
              record.updatedAt = Date.now();
              this.emitLiveFlow(groupRoom.id, null);
              this.persistAndBroadcast(record);
              return { halted: true, resultRecord: record };
            }
            return {
              halted: true,
              resultRecord: markPausedAt(i, ctrl.stopSource || "member", ctrl.stoppedRoomId || subRoomId),
            };
          }

          const cleanReply = (finalReply || accumulated || "").trim();
          if (!receivedDone && !cleanReply) {
            return {
              halted: true,
              resultRecord: markPausedAt(i, ctrl.stopSource || "member", ctrl.stoppedRoomId || subRoomId),
            };
          }

          // Strict Completion Gate: a timed-out or failed spoke turn MUST NEVER be marked `done`
          // or auto-advance to subsequent spokes / Lead wrap-up!
          const detectedTextErr = !stepErrorMsg
            ? this.extractTurnFailureFromText(cleanReply)
            : null;
          const resolvedFailureMsg = stepErrorMsg || detectedTextErr || (stepTimedOut ? "执行超时中止" : "");
          if (stepTimedOut || resolvedFailureMsg) {
            if (cleanReply) {
              const mirrorRes = this.mirrorMemberReplyToGroupIfMissing(
                groupRoom.id,
                p.id,
                cleanReply,
                {
                  kind: "normal",
                  squadMemberTask: mState.task,
                  steps: liveSteps.filter((s) => s.id !== `squad_boot_${p.id}`),
                  durationMs: Date.now() - stepStartedAt,
                  timedOut: stepTimedOut || undefined,
                  error: resolvedFailureMsg,
                },
              );
              if (mirrorRes.room) {
                groupRoom = mirrorRes.room;
              }
            }
            record.members[i] = {
              ...record.members[i],
              status: "error",
              liveText: undefined,
              error: resolvedFailureMsg,
              statusReason: resolvedFailureMsg,
              replyExcerpt: cleanReply ? summarizeReplyExcerpt(cleanReply) : undefined,
              fullReply: cleanReply || undefined,
              completedAt: Date.now(),
            };
            record.phase = "error";
            record.pausedAtIndex = i;
            record.pausedBy = "group";
            record.pausedMemberName = p.name;
            record.pausedSubRoomId = subRoomId;
            record.activeSubRoomId = undefined;
            record.activeStepIndex = undefined;
            record.statusText = isEn
              ? `Halted at ${p.name}: ${resolvedFailureMsg}`
              : `已在「${p.name}」处异常停机：${resolvedFailureMsg}`;
            record.updatedAt = Date.now();
            this.emitLiveFlow(groupRoom.id, null);
            const syncedOnError = this.persistAndBroadcast(record) || groupRoom;
            groupRoom = syncedOnError;
            this.broadcast({
              type: "squad_messages_updated",
              groupRoomId: groupRoom.id,
              room: groupRoom,
            });
            return { halted: true, resultRecord: record };
          }

          // Completion-integrity check: flag background-running claims so Lead/user never misreads as verified done
          const incompleteClaimWarning = detectIncompleteWorkClaim(cleanReply);
          const annotatedReply = incompleteClaimWarning
            ? `${cleanReply}\n\n⚠️ ${incompleteClaimWarning}`
            : cleanReply;

          const excerpt = summarizeReplyExcerpt(
            annotatedReply || (isEn ? "Completed task" : "已完成分工"),
          );

          if (annotatedReply) {
            const mirrorRes = this.mirrorMemberReplyToGroupIfMissing(
              groupRoom.id,
              p.id,
              annotatedReply,
              {
                kind: "normal",
                squadMemberTask: mState.task,
                steps: liveSteps.filter((s) => s.id !== `squad_boot_${p.id}`),
                ...(stepInteractivePrompt ? { interactivePrompt: stepInteractivePrompt } : {}),
                durationMs: Date.now() - stepStartedAt,
              },
            );
            if (mirrorRes.room) {
              groupRoom = mirrorRes.room;
            }
          }

          if (stepInteractivePrompt) {
            record.members[i] = {
              ...record.members[i],
              status: "paused",
              liveText: undefined,
              error: undefined,
              statusReason: isEn ? "Waiting for your confirmation" : "等待你在群内确认后继续",
              replyExcerpt: excerpt,
              fullReply: annotatedReply,
              completedAt: Date.now(),
            };
            record.phase = "paused";
            record.pausedAtIndex = i;
            record.pausedBy = "member";
            record.pausedMemberName = p.name;
            record.pausedSubRoomId = subRoomId;
            record.activeSubRoomId = undefined;
            record.activeStepIndex = undefined;
            record.statusText = isEn
              ? `${p.name} is waiting for your choice`
              : `「${p.name}」正在等待你的确认`;
            record.updatedAt = Date.now();
            this.emitLiveFlow(groupRoom.id, null);
            const syncedPromptPause = this.persistAndBroadcast(record) || groupRoom;
            groupRoom = syncedPromptPause;
            this.broadcast({
              type: "squad_messages_updated",
              groupRoomId: groupRoom.id,
              room: groupRoom,
            });
            return { halted: true, resultRecord: record };
          }

          record.members[i] = {
            ...record.members[i],
            status: "done",
            liveText: undefined,
            error: undefined,
            statusReason: incompleteClaimWarning || undefined,
            replyExcerpt: excerpt,
            fullReply: annotatedReply,
            completedAt: Date.now(),
          };
          record.updatedAt = Date.now();
          const syncedAfterMember = this.persistAndBroadcast(record) || groupRoom;
          groupRoom = syncedAfterMember;
          this.broadcast({
            type: "squad_messages_updated",
            groupRoomId: groupRoom.id,
            room: groupRoom,
          });
          return { halted: false };
        };

        // Lightweight DAG wave loop: runs independent members concurrently when `dependsOn` is declared,
        // and degrades 100% identically to sequential order when no `dependsOn` is declared.
        while (true) {
          const wave = resolveReadyMemberWave(record.members, params.startIndex);
          if (wave.length === 0) break;
          if (wave.length === 1) {
            const outcome = await runOneMemberAt(wave[0]);
            if (outcome.halted) {
              return outcome.resultRecord || record;
            }
          } else {
            const outcomes = await Promise.all(wave.map((idx) => runOneMemberAt(idx)));
            const halted = outcomes.find((o) => o.halted);
            if (halted) {
              return halted.resultRecord || record;
            }
          }
        }
      }

      if (isStopped()) {
        return markPausedAt(-1, ctrl.stopSource || "group");
      }

      const latestGroup = this.deps.kernel.getRoom(groupRoom.id) || groupRoom;
      const deliveredItems = record.members.filter(
        (m) => m.status === "done" && Boolean((m.fullReply || m.replyExcerpt || "").trim()),
      );

      // Step 4: Lead Wrap-Up directly in the group room
      if (deliveredItems.length > 0 && !isStopped()) {
        const wrapRunId = createFlowRunId("sqwrap");
        ctrl.activeBackendRoomId = latestGroup.id;
        ctrl.activeBackendRunId = wrapRunId;

        const wrapStartedAt = Date.now();
        const wrapSpeaker = leadPersona || latestGroup.personas[0] || null;
        let wrapSteps: ExecutionStep[] = [
          {
            id: "squad_lead_wrapup_boot",
            kind: "thinking",
            title: isEn
              ? `${wrapSpeaker?.name || "Lead"} is consolidating team results…`
              : `${wrapSpeaker?.name || "主控"} 正在汇总各成员成果并收尾…`,
            state: "active",
          },
        ];

        record.phase = "summarizing";
        record.activeSubRoomId = latestGroup.id;
        record.activeStepIndex = -1;
        record.statusText = isEn
          ? `${wrapSpeaker?.name || "Lead"} is wrapping up…`
          : `${wrapSpeaker?.name || "主控"} 正在收尾交付…`;
        record.updatedAt = Date.now();
        this.persistAndBroadcast(record);

        const wrapBadge = isEn ? "Lead Wrap-Up" : "主控汇总收尾";
        this.emitLiveFlow(latestGroup.id, {
          recordKey: record.key,
          groupRoomId: latestGroup.id,
          phase: "summarizing",
          activeBackendRoomId: latestGroup.id,
          activeRunId: wrapRunId,
          speaker: wrapSpeaker,
          stepIndex: -1,
          totalMembers,
          badgeText: wrapBadge,
          liveText: "",
          steps: wrapSteps,
          startedAt: wrapStartedAt,
        });

        const skippedNames = record.members
          .filter((m) => m.status === "skipped")
          .map((m) => m.personaName);

        const internalSynthPrompt = isEn
          ? [
              `The assigned team members have posted their updates in the group for "${record.projectTitle}" (${record.mainBrief}):`,
              ...deliveredItems.map(
                (item) =>
                  `- ${item.personaName} (${item.role}): ${item.fullReply || item.replyExcerpt || ""}`,
              ),
              skippedNames.length > 0 ? `(Skipped by user: ${skippedNames.join(", ")})` : "",
              "",
              "As the group Lead, write a natural, concise wrap-up reply directly to the user: confirm how the pieces fit together, give the consolidated deliverable/next steps, and ask if anything needs tweaking. Do NOT emit any ```tedcub-squad block.",
            ]
              .filter(Boolean)
              .join("\n")
          : [
              `刚才群成员已经针对「${record.projectTitle}」（主任务：${record.mainBrief}）在群里汇报完各自结果：`,
              ...deliveredItems.map(
                (item) =>
                  `- ${item.personaName}（${item.role}）：${item.fullReply || item.replyExcerpt || ""}`,
              ),
              skippedNames.length > 0 ? `（用户已跳过成员：${skippedNames.join("、")}）` : "",
              "",
              "请你作为群主控，用自然大白话向用户做最后收尾：把大家的结果串成一份清晰的最终交付与下一步建议，顺便问一句需不需要微调。不要输出任何 ```tedcub-squad 代码块。",
            ]
              .filter(Boolean)
              .join("\n");

        let wrapAcc = "";
        let wrapAborted = false;
        let wrapFailedMsg: string | null = null;
        let wrapPlan: TaskPlanStep[] = [];
        let wrapInteractivePrompt: InteractivePromptPayload | null = null;
        let wrapPendingApprovals: SquadPendingApprovalSnapshot[] = [];

        const emitWrapLive = () => {
          this.emitLiveFlow(latestGroup.id, {
            recordKey: record.key,
            groupRoomId: latestGroup.id,
            phase: "summarizing",
            activeBackendRoomId: latestGroup.id,
            activeRunId: wrapRun.runId,
            speaker: wrapSpeaker,
            stepIndex: -1,
            totalMembers,
            badgeText: wrapBadge,
            liveText: wrapAcc,
            steps: wrapSteps,
            plan: wrapPlan.length > 0 ? wrapPlan : undefined,
            interactivePrompt: wrapInteractivePrompt,
            pendingApprovals:
              wrapPendingApprovals.length > 0 ? wrapPendingApprovals : undefined,
            startedAt: wrapStartedAt,
          });
        };

        const activeModel = this.deps.engine.getActiveModelInfo().model;
        const wrapRun = this.deps.activeTurnHub.createRun(
          latestGroup.id,
          internalSynthPrompt,
          undefined,
          activeModel,
          { runId: wrapRunId },
        );
        ctrl.activeBackendRunId = wrapRun.runId;

        try {
          await this.deps.engine.sendMessage(
            latestGroup.id,
            internalSynthPrompt,
            (ev) => {
              this.deps.activeTurnHub.pushEvent(wrapRun, ev);
              if (isStopped()) return;

              if (ev.type === "step_upsert") {
                const withoutBoot = wrapSteps.filter((s) => s.id !== "squad_lead_wrapup_boot");
                wrapSteps = upsertStep(withoutBoot, ev.step);
                emitWrapLive();
              } else if (ev.type === "plan_update") {
                wrapPlan = ev.steps.map((s) => ({ ...s }));
                emitWrapLive();
              } else if (ev.type === "interactive_prompt") {
                wrapInteractivePrompt = ev.prompt;
                emitWrapLive();
              } else if (ev.type === "permission_request") {
                const reqSnap: SquadPendingApprovalSnapshot = {
                  requestId: ev.request.requestId,
                  roomId: ev.request.roomId,
                  source: ev.request.source,
                  toolName: ev.request.toolName,
                  capability: ev.request.capability,
                  title: ev.request.title,
                  detail: ev.request.detail,
                  command: ev.request.command,
                  targetPaths: ev.request.targetPaths,
                  reason: ev.request.reason,
                  createdAt: ev.request.createdAt,
                };
                const existingIdx = wrapPendingApprovals.findIndex(
                  (a) => a.requestId === reqSnap.requestId,
                );
                if (existingIdx >= 0) {
                  wrapPendingApprovals[existingIdx] = reqSnap;
                } else {
                  wrapPendingApprovals = [...wrapPendingApprovals, reqSnap];
                }
                emitWrapLive();
              } else if (ev.type === "permission_resolved") {
                wrapPendingApprovals = wrapPendingApprovals.filter(
                  (a) => a.requestId !== ev.requestId,
                );
                emitWrapLive();
              } else if (ev.type === "delta") {
                wrapAcc += ev.text;
                emitWrapLive();
              } else if (ev.type === "aborted") {
                wrapAborted = true;
              } else if (ev.type === "done") {
                const wrapErr =
                  ev.result.error ||
                  ev.result.assistantMessage?.meta?.error ||
                  ev.result.trace?.error ||
                  (ev.result.timedOut ? "主控汇总超时中止" : "") ||
                  this.extractTurnFailureFromText(ev.result.assistantMessage?.content || "");
                if (wrapErr) {
                  wrapFailedMsg = wrapErr;
                }
              }
            },
            {
              personaId: wrapSpeaker?.id,
              locale: ctrl.locale,
              skipPersistUserMessage: true,
              disabledContextPlugins: ["squad-dispatch"],
              signal: wrapRun.abortController.signal,
            },
          );
        } catch (wrapErr) {
          const msg = (wrapErr as Error).message || "Wrap-up failed";
          if (wrapAborted || isStopped() || wrapRun.abortController.signal.aborted) {
            wrapAborted = true;
          } else {
            wrapFailedMsg = msg;
            this.deps.activeTurnHub.failRun(wrapRun, msg);
            this.broadcast({
              type: "squad_notice",
              roomId: latestGroup.id,
              message: isEn ? `Wrap-up failed: ${msg}` : `主控收尾失败：${msg}`,
            });
          }
        } finally {
          this.deps.activeTurnHub.markRunSettled(wrapRun);
          ctrl.activeBackendRoomId = null;
          ctrl.activeBackendRunId = null;
        }

        const freshAfterWrap = this.deps.kernel.getRoom(latestGroup.id) || latestGroup;
        this.broadcast({
          type: "squad_messages_updated",
          groupRoomId: latestGroup.id,
          room: freshAfterWrap,
        });

        if (wrapAborted || isStopped() || wrapRun.abortController.signal.aborted) {
          return markPausedAt(-1, ctrl.stopSource || "group");
        }
        if (wrapFailedMsg) {
          this.emitLiveFlow(latestGroup.id, null);
          record.phase = "error";
          record.pausedAtIndex = -1;
          record.pausedBy = "group";
          record.pausedMemberName = undefined;
          record.pausedSubRoomId = undefined;
          record.activeSubRoomId = undefined;
          record.activeStepIndex = undefined;
          record.statusText = isEn
            ? `Lead wrap-up halted: ${wrapFailedMsg}`
            : `主控汇总收尾异常停机：${wrapFailedMsg}`;
          record.updatedAt = Date.now();
          this.persistAndBroadcast(record);
          return record;
        }
      }

      this.emitLiveFlow(latestGroup.id, null);
      this.pendingFollowUpsByGroup.delete(latestGroup.id);
      record.phase = "done";
      record.activeSubRoomId = undefined;
      record.activeStepIndex = undefined;
      record.pausedAtIndex = undefined;
      record.pausedBy = undefined;
      record.pausedSubRoomId = undefined;
      record.pausedMemberName = undefined;
      record.statusText = isEn
        ? `Done · ${deliveredItems.length} member(s) delivered`
        : `已完成 · ${deliveredItems.length} 位成员已交付`;
      record.updatedAt = Date.now();
      const finalGroup = this.persistAndBroadcast(record, []) || latestGroup;
      this.broadcast({
        type: "squad_messages_updated",
        groupRoomId: latestGroup.id,
        room: finalGroup,
      });
      return record;
    } catch (err) {
      this.emitLiveFlow(ctrl.groupRoomId, null);
      if (isStopped()) {
        return record;
      }
      record.phase = "error";
      record.activeSubRoomId = undefined;
      record.activeStepIndex = undefined;
      record.statusText = isEn
        ? `Stopped: ${(err as Error).message}`
        : `执行中断：${(err as Error).message}`;
      record.updatedAt = Date.now();
      this.persistAndBroadcast(record);
      return record;
    } finally {
      this.unregisterController(ctrl);
    }
  }
}
