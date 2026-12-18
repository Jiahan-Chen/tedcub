import crypto from "node:crypto";
import type {
  ChatAttachment,
  ExecutionStep,
  InteractivePromptPayload,
  Persona,
  TaskPlanStep,
  VirtualRoom,
} from "@chat-sop/sop-kernel";
import type { PendingApprovalRequest } from "@chat-sop/harness-auth";
import type { GroupReviewStreamEvent, StreamTurnEvent } from "@chat-sop/harness-pi";

export interface ActiveGroupReviewMemberState {
  personaId: string;
  name: string;
  avatar: string;
  role: string;
  focus?: string;
  status: "waiting" | "streaming" | "done" | "error";
  text: string;
  durationMs?: number;
  error?: string;
}

export interface ActiveGroupReviewLeadSummaryState {
  personaId: string;
  name: string;
  avatar: string;
  role: string;
  status: "streaming" | "done" | "error";
  text: string;
  error?: string;
}

export interface ActiveGroupReviewState {
  reviewId: string;
  topic: string;
  members: ActiveGroupReviewMemberState[];
  leadSummary?: ActiveGroupReviewLeadSummaryState;
}

export interface ActiveTurnSnapshot {
  type: "turn_snapshot";
  kind: "chat" | "group_review";
  runId: string;
  roomId: string;
  startedAt: number;
  userText: string;
  attachments?: ChatAttachment[];
  persona?: Persona;
  room?: VirtualRoom;
  steps: ExecutionStep[];
  plan?: TaskPlanStep[];
  interactivePrompt?: InteractivePromptPayload;
  pendingApprovals: PendingApprovalRequest[];
  text: string;
  model?: string;
  review?: ActiveGroupReviewState;
}

export type HubTurnEvent =
  | StreamTurnEvent
  | GroupReviewStreamEvent
  | { type: "error"; message: string };

export type TurnSubscriber = (ev: HubTurnEvent) => void;

export type RoomTurnGlobalStatus =
  | "running"
  | "waiting_approval"
  | "completed"
  | "aborted"
  | "error";

export interface ActiveTurnStatusItem {
  roomId: string;
  runId: string;
  status: "running" | "waiting_approval";
  startedAt: number;
}

export interface RoomTurnStatusEvent {
  type: "turn_status";
  roomId: string;
  runId: string;
  source?: "chat" | "schedule" | "dispatch";
  status: RoomTurnGlobalStatus;
  startedAt?: number;
  room?: VirtualRoom;
  partialSaved?: boolean;
  hasInteractivePrompt?: boolean;
  abortReason?: string;
  error?: string;
  timestamp: number;
}

export type GlobalTurnStatusSubscriber = (ev: RoomTurnStatusEvent) => void;

export interface ActiveTurnHubHooks {
  onRunBound?: (run: ActiveTurnRun) => void;
  onRunEvent?: (run: ActiveTurnRun, ev: HubTurnEvent) => void;
  onRunFinished?: (roomId: string, runId?: string) => void;
}

export interface ActiveTurnRun {
  kind: "chat" | "group_review";
  source?: "chat" | "schedule" | "dispatch";
  runId: string;
  roomId: string | null;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "done" | "aborted" | "error";
  userText: string;
  attachments?: ChatAttachment[];
  persona?: Persona;
  room?: VirtualRoom;
  steps: ExecutionStep[];
  plan?: TaskPlanStep[];
  interactivePrompt?: InteractivePromptPayload;
  pendingApprovals: PendingApprovalRequest[];
  text: string;
  model?: string;
  review?: ActiveGroupReviewState;
  abortController: AbortController;
  abortReason?: string;
  terminalEvent?: HubTurnEvent;
  subscribers: Set<TurnSubscriber>;
  settled: boolean;
  settlementPromise: Promise<void>;
  resolveSettlement: () => void;
}

const SAFE_CLIENT_RUN_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

/**
 * Server-owned in-flight turn registry.
 * Decouples LLM/Agent execution lifetime from any individual browser SSE connection
 * so refreshing or closing a tab NEVER kills an active turn, and reopening the room
 * immediately restores live thinking steps, streamed text, elapsed time, and SSE updates.
 */
export class ActiveTurnHub {
  private readonly runsByRoom = new Map<string, ActiveTurnRun>();
  private readonly runsById = new Map<string, ActiveTurnRun>();
  private readonly cleanupTimers = new Map<string, NodeJS.Timeout>();
  private readonly runIdCleanupTimers = new Map<string, NodeJS.Timeout>();
  private readonly preAbortedRunIds = new Map<string, NodeJS.Timeout>();
  private readonly globalSubscribers = new Set<GlobalTurnStatusSubscriber>();

  constructor(private readonly hooks?: ActiveTurnHubHooks) {}

  private emitGlobalStatus(ev: RoomTurnStatusEvent): void {
    for (const sub of Array.from(this.globalSubscribers)) {
      try {
        sub(ev);
      } catch {
        this.globalSubscribers.delete(sub);
      }
    }
  }

  subscribeGlobalStatus(listener: GlobalTurnStatusSubscriber): () => void {
    this.globalSubscribers.add(listener);
    return () => {
      this.globalSubscribers.delete(listener);
    };
  }

  createRun(
    initialRoomId: string | null,
    userText: string,
    attachments?: ChatAttachment[],
    model?: string,
    options?: {
      kind?: "chat" | "group_review";
      source?: "chat" | "schedule" | "dispatch";
      runId?: string;
      initialReview?: ActiveGroupReviewState;
    },
  ): ActiveTurnRun {
    const requestedRunId =
      typeof options?.runId === "string" &&
      SAFE_CLIENT_RUN_ID_RE.test(options.runId) &&
      !this.runsById.has(options.runId)
        ? options.runId
        : `run_${crypto.randomBytes(4).toString("hex")}`;

    const abortController = new AbortController();
    const preAbortTimer = this.preAbortedRunIds.get(requestedRunId);
    if (preAbortTimer) {
      clearTimeout(preAbortTimer);
      this.preAbortedRunIds.delete(requestedRunId);
      abortController.abort(new Error("aborted_before_start"));
    }

    let resolveSettlement!: () => void;
    const settlementPromise = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });

    const run: ActiveTurnRun = {
      kind: options?.kind ?? "chat",
      ...(options?.source ? { source: options.source } : {}),
      runId: requestedRunId,
      roomId: null,
      startedAt: Date.now(),
      status: "running",
      userText,
      attachments,
      steps: [],
      pendingApprovals: [],
      text: "",
      model,
      review: options?.initialReview,
      abortController,
      subscribers: new Set(),
      settled: false,
      settlementPromise,
      resolveSettlement,
    };

    this.runsById.set(run.runId, run);
    if (initialRoomId) {
      this.bindRoom(run, initialRoomId);
    }
    return run;
  }

  abortRun(runId: string, reason = "user_aborted"): { aborted: boolean; roomId: string | null } {
    const cleanId = runId.trim();
    if (!cleanId) return { aborted: false, roomId: null };
    const run = this.runsById.get(cleanId);
    if (run) {
      run.abortReason = reason;
      if (!run.abortController.signal.aborted) {
        run.abortController.abort(new Error(reason));
      }
      return { aborted: true, roomId: run.roomId };
    }
    // Race guard: if client clicks Stop before the POST stream handler finishes parsing body,
    // remember the pre-aborted runId briefly so createRun() immediately aborts it.
    if (SAFE_CLIENT_RUN_ID_RE.test(cleanId)) {
      const prev = this.preAbortedRunIds.get(cleanId);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        this.preAbortedRunIds.delete(cleanId);
      }, 15_000);
      timer.unref();
      this.preAbortedRunIds.set(cleanId, timer);
      return { aborted: true, roomId: null };
    }
    return { aborted: false, roomId: null };
  }

  private scheduleRunIdCleanup(runId: string): void {
    const prev = this.runIdCleanupTimers.get(runId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.runsById.delete(runId);
      this.runIdCleanupTimers.delete(runId);
    }, 15_000);
    timer.unref();
    this.runIdCleanupTimers.set(runId, timer);
  }

  private bindRoom(run: ActiveTurnRun, roomId: string): void {
    const prevTimer = this.cleanupTimers.get(roomId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.cleanupTimers.delete(roomId);
    }
    const changed = run.roomId !== roomId;
    run.roomId = roomId;
    this.runsByRoom.set(roomId, run);
    try {
      this.hooks?.onRunBound?.(run);
    } catch {
      // ignore persistence hook errors
    }
    if (changed && run.status === "running" && !run.abortController.signal.aborted) {
      this.emitGlobalStatus({
        type: "turn_status",
        roomId,
        runId: run.runId,
        status: run.pendingApprovals.length > 0 ? "waiting_approval" : "running",
        startedAt: run.startedAt,
        room: run.room,
        timestamp: Date.now(),
      });
    }
  }

  private static pickNewerRoomSnapshot(
    current: VirtualRoom | undefined,
    incoming: VirtualRoom,
  ): VirtualRoom {
    if (!current || current.id !== incoming.id) return incoming;
    const curMs = Date.parse(current.updatedAt || "");
    const incMs = Date.parse(incoming.updatedAt || "");
    if (Number.isFinite(curMs) && Number.isFinite(incMs) && curMs > incMs) {
      return current;
    }
    return incoming;
  }

  /**
   * Synchronizes out-of-band room metadata mutations (e.g. pinning, renaming, auth changes)
   * into the active run so subsequent `turn_status`, `turn_snapshot`, or `speaker_resolved`
   * frames never overwrite fresh state with a pre-mutation snapshot.
   */
  syncRoom(room: VirtualRoom): void {
    const run = this.runsByRoom.get(room.id);
    if (!run) return;
    const nextRoom = ActiveTurnHub.pickNewerRoomSnapshot(run.room, room);
    run.room = nextRoom;
    if (run.persona && nextRoom.personas.length > 0) {
      const matched = nextRoom.personas.find((p) => p.id === run.persona!.id);
      if (matched) {
        run.persona = matched;
      }
    }
  }

  pushEvent(run: ActiveTurnRun, ev: HubTurnEvent): void {
    if (run.status !== "running") return;

    const prevApprovalCount = run.pendingApprovals.length;
    let outboundEv: HubTurnEvent = ev;

    if (ev.type === "room_created") {
      run.room = ActiveTurnHub.pickNewerRoomSnapshot(run.room, ev.room);
      if (run.room.personas[0] && !run.persona) {
        run.persona = run.room.personas[0];
      }
      if (run.room !== ev.room) {
        outboundEv = { ...ev, room: run.room };
      }
      this.bindRoom(run, ev.room.id);
    } else if (ev.type === "speaker_resolved") {
      const nextRoom = ActiveTurnHub.pickNewerRoomSnapshot(run.room, ev.room);
      const nextPersona =
        nextRoom !== ev.room
          ? nextRoom.personas.find((p) => p.id === ev.persona.id) || ev.persona
          : ev.persona;
      run.persona = nextPersona;
      run.room = nextRoom;
      if (nextRoom !== ev.room) {
        outboundEv = { ...ev, room: nextRoom, persona: nextPersona };
      }
      if (!run.roomId) this.bindRoom(run, ev.room.id);
    } else if (ev.type === "persona_initialized") {
      const nextRoom = ActiveTurnHub.pickNewerRoomSnapshot(run.room, ev.room);
      const nextPersona =
        nextRoom !== ev.room
          ? nextRoom.personas.find((p) => p.id === ev.persona.id) || ev.persona
          : ev.persona;
      run.persona = nextPersona;
      run.room = nextRoom;
      if (nextRoom !== ev.room) {
        outboundEv = { ...ev, room: nextRoom, persona: nextPersona };
      }
    } else if (ev.type === "llm_switched") {
      run.model = ev.model;
      if (!ev.temporary) {
        if (ev.room) {
          const nextRoom = ActiveTurnHub.pickNewerRoomSnapshot(run.room, ev.room);
          run.room = nextRoom;
          if (nextRoom !== ev.room) {
            outboundEv = { ...ev, room: nextRoom };
          }
        } else if (run.room) {
          run.room = {
            ...run.room,
            preferredLlm: { mode: ev.mode, model: ev.model },
          };
        }
      }
    } else if (ev.type === "step_upsert") {
      const idx = run.steps.findIndex((s) => s.id === ev.step.id);
      if (idx >= 0) {
        run.steps[idx] = ev.step;
      } else {
        run.steps.push(ev.step);
      }
    } else if (ev.type === "plan_update") {
      run.plan = ev.steps.map((s) => ({ ...s }));
    } else if (ev.type === "interactive_prompt") {
      run.interactivePrompt = ev.prompt;
    } else if (ev.type === "permission_request") {
      const idx = run.pendingApprovals.findIndex((p) => p.requestId === ev.request.requestId);
      if (idx >= 0) {
        run.pendingApprovals[idx] = ev.request;
      } else {
        run.pendingApprovals.push(ev.request);
      }
      if (
        prevApprovalCount === 0 &&
        run.pendingApprovals.length > 0 &&
        run.roomId &&
        this.runsByRoom.get(run.roomId) === run
      ) {
        this.emitGlobalStatus({
          type: "turn_status",
          roomId: run.roomId,
          runId: run.runId,
          status: "waiting_approval",
          startedAt: run.startedAt,
          room: run.room,
          timestamp: Date.now(),
        });
      }
    } else if (ev.type === "permission_resolved") {
      run.pendingApprovals = run.pendingApprovals.filter((p) => p.requestId !== ev.requestId);
      if (
        prevApprovalCount > 0 &&
        run.pendingApprovals.length === 0 &&
        run.roomId &&
        this.runsByRoom.get(run.roomId) === run
      ) {
        this.emitGlobalStatus({
          type: "turn_status",
          roomId: run.roomId,
          runId: run.runId,
          status: "running",
          startedAt: run.startedAt,
          room: run.room,
          timestamp: Date.now(),
        });
      }
    } else if (ev.type === "delta") {
      run.text += ev.text;
    } else if (ev.type === "review_started") {
      run.review = {
        reviewId: ev.reviewId,
        topic: run.userText,
        members: ev.members.map((m) => ({
          personaId: m.personaId,
          name: m.name,
          avatar: m.avatar,
          role: m.role,
          ...(m.focus ? { focus: m.focus } : {}),
          status: "waiting",
          text: "",
        })),
      };
    } else if (ev.type === "review_member_start") {
      if (run.review) {
        run.review = {
          ...run.review,
          members: run.review.members.map((m) =>
            m.personaId === ev.personaId ? { ...m, status: "streaming" } : m,
          ),
        };
      }
    } else if (ev.type === "review_member_delta") {
      if (run.review) {
        run.review = {
          ...run.review,
          members: run.review.members.map((m) =>
            m.personaId === ev.personaId
              ? { ...m, status: "streaming", text: m.text + ev.text }
              : m,
          ),
        };
      }
    } else if (ev.type === "review_member_done") {
      if (run.review) {
        run.review = {
          ...run.review,
          members: run.review.members.map((m) =>
            m.personaId === ev.personaId
              ? {
                  ...m,
                  status: ev.error ? "error" : "done",
                  text: ev.message.content,
                  durationMs: ev.durationMs,
                  error: ev.error,
                }
              : m,
          ),
        };
      }
    } else if (ev.type === "review_lead_start") {
      if (run.review) {
        run.review = {
          ...run.review,
          leadSummary: {
            personaId: ev.personaId,
            name: ev.personaName,
            avatar: ev.personaAvatar,
            role: ev.personaRole,
            status: "streaming",
            text: "",
          },
        };
      }
    } else if (ev.type === "review_lead_delta") {
      if (run.review?.leadSummary) {
        run.review = {
          ...run.review,
          leadSummary: {
            ...run.review.leadSummary,
            status: "streaming",
            text: run.review.leadSummary.text + ev.text,
          },
        };
      }
    } else if (ev.type === "review_lead_done") {
      if (run.review?.leadSummary) {
        run.review = {
          ...run.review,
          leadSummary: {
            ...run.review.leadSummary,
            status: ev.error ? "error" : "done",
            text: ev.message?.content || run.review.leadSummary.text,
            ...(ev.error ? { error: ev.error } : {}),
          },
        };
      }
    } else if (ev.type === "review_done" || ev.type === "review_aborted") {
      run.status = ev.type === "review_done" ? "done" : "aborted";
      run.finishedAt = Date.now();
      const nextRoom = ActiveTurnHub.pickNewerRoomSnapshot(run.room, ev.room);
      run.room = nextRoom;
      if (nextRoom !== ev.room) {
        outboundEv = { ...ev, room: nextRoom };
      }
      run.terminalEvent = outboundEv;
    } else if (ev.type === "done" || ev.type === "aborted" || ev.type === "error") {
      run.status = ev.type;
      run.finishedAt = Date.now();
      if (ev.type === "done") {
        const nextRoom = ActiveTurnHub.pickNewerRoomSnapshot(run.room, ev.result.room);
        run.room = nextRoom;
        if (nextRoom !== ev.result.room) {
          outboundEv = { ...ev, result: { ...ev.result, room: nextRoom } };
        }
      } else if (ev.type === "aborted" && ev.room) {
        const nextRoom = ActiveTurnHub.pickNewerRoomSnapshot(run.room, ev.room);
        run.room = nextRoom;
        if (nextRoom !== ev.room) {
          outboundEv = { ...ev, room: nextRoom };
        }
      }
      run.terminalEvent = outboundEv;
    }

    for (const sub of Array.from(run.subscribers)) {
      try {
        sub(outboundEv);
      } catch {
        run.subscribers.delete(sub);
      }
    }

    if (run.status === "running") {
      try {
        this.hooks?.onRunEvent?.(run, outboundEv);
      } catch {
        // ignore persistence hook errors
      }
    }

    if (run.status !== "running") {
      if (run.roomId) {
        try {
          this.hooks?.onRunFinished?.(run.roomId, run.runId);
        } catch {
          // ignore persistence hook errors
        }
      }
      run.subscribers.clear();
      this.markRunSettled(run);
      this.scheduleRunIdCleanup(run.runId);
      if (run.roomId && this.runsByRoom.get(run.roomId) === run) {
        const rid = run.roomId;
        if (ev.type === "done") {
          const doneRoom =
            outboundEv.type === "done" ? outboundEv.result.room : ev.result.room;
          this.emitGlobalStatus({
            type: "turn_status",
            roomId: rid,
            runId: run.runId,
            ...(run.source ? { source: run.source } : {}),
            status: "completed",
            room: doneRoom,
            ...(ev.result.interactivePrompt || run.interactivePrompt
              ? { hasInteractivePrompt: true }
              : {}),
            timestamp: Date.now(),
          });
        } else if (ev.type === "review_done") {
          this.emitGlobalStatus({
            type: "turn_status",
            roomId: rid,
            runId: run.runId,
            status: "completed",
            room: ev.room,
            timestamp: Date.now(),
          });
        } else if (ev.type === "aborted") {
          this.emitGlobalStatus({
            type: "turn_status",
            roomId: rid,
            runId: run.runId,
            status: "aborted",
            room: (outboundEv.type === "aborted" ? outboundEv.room : ev.room) ?? run.room,
            partialSaved: ev.partialSaved,
            ...(run.abortReason ? { abortReason: run.abortReason } : {}),
            timestamp: Date.now(),
          });
        } else if (ev.type === "review_aborted") {
          this.emitGlobalStatus({
            type: "turn_status",
            roomId: rid,
            runId: run.runId,
            status: "aborted",
            room: ev.room,
            partialSaved: ev.opinions.length > 0,
            timestamp: Date.now(),
          });
        } else if (ev.type === "error") {
          this.emitGlobalStatus({
            type: "turn_status",
            roomId: rid,
            runId: run.runId,
            status: "error",
            room: run.room,
            error: ev.message,
            timestamp: Date.now(),
          });
        }
        const timer = setTimeout(() => {
          if (this.runsByRoom.get(rid) === run) {
            this.runsByRoom.delete(rid);
          }
          this.cleanupTimers.delete(rid);
        }, 15_000);
        timer.unref();
        this.cleanupTimers.set(rid, timer);
      }
    }
  }

  markRunSettled(run: ActiveTurnRun): void {
    if (run.settled) return;
    run.settled = true;
    run.resolveSettlement();
  }

  /**
   * Waits for an active run in `roomId` to reach a settled terminal state (e.g. after abort
   * persistence finishes) so a superseding mid-flight turn never races with cleanup.
   */
  async waitForRoomSettlement(roomId: string, timeoutMs = 4000): Promise<boolean> {
    const run = this.runsByRoom.get(roomId);
    if (!run || run.settled || run.status !== "running") return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        run.settlementPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(100, timeoutMs));
          timer.unref?.();
        }),
      ]);
      return run.settled || run.status !== "running";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  failRun(run: ActiveTurnRun, message: string): void {
    if (run.status !== "running") {
      this.markRunSettled(run);
      return;
    }
    this.pushEvent(run, { type: "error", message });
  }

  /**
   * Immediately terminates and removes any active in-flight run for `roomId`
   * (used when a room is deleted, cleared, hidden, dissolved, or reaped by the whitelist guard).
   */
  forceAbortRoom(roomId: string): boolean {
    const prevTimer = this.cleanupTimers.get(roomId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.cleanupTimers.delete(roomId);
    }
    const run = this.runsByRoom.get(roomId);
    if (!run) return false;
    if (!run.abortController.signal.aborted) {
      run.abortController.abort(new Error("room_force_aborted"));
    }
    if (run.status === "running") {
      if (run.kind === "group_review" && run.room) {
        this.pushEvent(run, {
          type: "review_aborted",
          reviewId: run.review?.reviewId || "",
          room: run.room,
          topicMessage: {
            id: `aborted_topic_${Date.now()}`,
            segmentId: run.room.activeSegmentId || "seg_001",
            role: "user",
            content: run.userText,
            createdAt: new Date(run.startedAt).toISOString(),
            estimatedTokens: 0,
            meta: { kind: "group_review_topic" },
          },
          opinions: [],
        });
      } else {
        this.pushEvent(run, {
          type: "aborted",
          roomId,
          partialSaved: false,
        });
      }
    }
    const timerAfterPush = this.cleanupTimers.get(roomId);
    if (timerAfterPush) {
      clearTimeout(timerAfterPush);
      this.cleanupTimers.delete(roomId);
    }
    this.markRunSettled(run);
    this.runsByRoom.delete(roomId);
    this.runsById.delete(run.runId);
    try {
      this.hooks?.onRunFinished?.(roomId, run.runId);
    } catch {
      // ignore persistence hook errors
    }
    return true;
  }

  /**
   * Force-aborts any running turn whose room is no longer in the visible active whitelist
   * or whose `startedAt` predates `room.clearedTs`.
   */
  reconcileWhitelist(
    whitelist: Map<string, { clearedTs?: number }>,
  ): string[] {
    const reaped: string[] = [];
    for (const [roomId, run] of Array.from(this.runsByRoom.entries())) {
      if (run.status !== "running") continue;
      const allowed = whitelist.get(roomId);
      const isStale =
        !allowed ||
        (typeof allowed.clearedTs === "number" &&
          Number.isFinite(allowed.clearedTs) &&
          run.startedAt < allowed.clearedTs);
      if (isStale) {
        if (this.forceAbortRoom(roomId)) {
          reaped.push(roomId);
        }
      }
    }
    return reaped;
  }

  subscribe(run: ActiveTurnRun, listener: TurnSubscriber): () => void {
    run.subscribers.add(listener);
    return () => {
      run.subscribers.delete(listener);
    };
  }

  getUnsettledRoomTurn(roomId: string): Promise<void> | undefined {
    const run = this.runsByRoom.get(roomId);
    return run && !run.settled ? run.settlementPromise : undefined;
  }

  getRunningRun(roomId: string): ActiveTurnRun | null {
    const run = this.runsByRoom.get(roomId);
    if (!run || run.status !== "running") return null;
    return run;
  }

  getRecentFinishedRun(roomId: string): ActiveTurnRun | null {
    const run = this.runsByRoom.get(roomId);
    if (!run || run.status === "running") return null;
    return run;
  }

  getSnapshot(run: ActiveTurnRun): ActiveTurnSnapshot {
    return {
      type: "turn_snapshot",
      kind: run.kind,
      runId: run.runId,
      roomId: run.roomId || "",
      startedAt: run.startedAt,
      userText: run.userText,
      attachments: run.attachments,
      persona: run.persona,
      room: run.room,
      steps: run.steps.map((s) => ({ ...s })),
      plan: run.plan ? run.plan.map((s) => ({ ...s })) : undefined,
      interactivePrompt: run.interactivePrompt,
      pendingApprovals: run.pendingApprovals.map((p) => ({ ...p })),
      text: run.text,
      model: run.model,
      review: run.review
        ? {
            reviewId: run.review.reviewId,
            topic: run.review.topic,
            members: run.review.members.map((m) => ({ ...m })),
            ...(run.review.leadSummary ? { leadSummary: { ...run.review.leadSummary } } : {}),
          }
        : undefined,
    };
  }

  listRunningRoomIds(): string[] {
    const out: string[] = [];
    for (const [roomId, run] of this.runsByRoom.entries()) {
      if (run.status === "running") out.push(roomId);
    }
    return out;
  }

  listRunningInteractiveRoomIds(): string[] {
    const out: string[] = [];
    for (const [roomId, run] of this.runsByRoom.entries()) {
      if (run.status === "running" && run.source !== "schedule") out.push(roomId);
    }
    return out;
  }

  hasRunningScheduleTurn(): boolean {
    for (const run of this.runsByRoom.values()) {
      if (run.status === "running" && run.source === "schedule") return true;
    }
    return false;
  }

  listRecentlyFinishedRoomIds(): string[] {
    const out: string[] = [];
    for (const [roomId, run] of this.runsByRoom.entries()) {
      if (run.status !== "running" && run.status !== "aborted") {
        out.push(roomId);
      } else if (run.status === "aborted" && run.terminalEvent?.type === "aborted" && run.terminalEvent.partialSaved) {
        out.push(roomId);
      }
    }
    return out;
  }

  listActiveTurnStatuses(): ActiveTurnStatusItem[] {
    const out: ActiveTurnStatusItem[] = [];
    for (const [roomId, run] of this.runsByRoom.entries()) {
      if (run.status === "running") {
        out.push({
          roomId,
          runId: run.runId,
          status: run.pendingApprovals.length > 0 ? "waiting_approval" : "running",
          startedAt: run.startedAt,
        });
      }
    }
    return out;
  }
}
