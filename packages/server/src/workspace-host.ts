import type { SopKernel, VirtualRoom } from "@chat-sop/sop-kernel";
import {
  DEFAULT_DISPATCH_DAILY_BUDGET,
  type ChatSopEngine,
  type WorkspaceHost,
} from "@chat-sop/harness-pi";
import type { ActiveTurnHub } from "./active-turns.js";

export interface WorkspaceHostDeps {
  kernel: SopKernel;
  engine: ChatSopEngine;
  activeTurnHub: ActiveTurnHub;
  /** Stops background work of a room (turn controller, approvals, SSE state). */
  terminateRoomBackgroundWork: (
    roomId: string,
    reason: string,
    options?: { force?: boolean; clearSessionGrants?: boolean },
  ) => void;
  emitRoomUpdated: (room: VirtualRoom) => void;
  emitRoomDeleted?: (roomId: string) => void;
  emitRoomMessagesUpdated?: (roomId: string, room?: VirtualRoom) => void;
  supportsRoomLlmEffort?: WorkspaceHost["supportsRoomLlmEffort"];
}

export function resolveDailyBudget(engine: ChatSopEngine): number {
  const raw = process.env.TEDCUB_DISPATCH_DAILY_BUDGET;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  const configured = engine.authManager.getPolicy().governance?.dispatchDailyBudget;
  if (typeof configured === "number" && Number.isFinite(configured) && configured >= 0) {
    return Math.floor(configured);
  }
  return DEFAULT_DISPATCH_DAILY_BUDGET;
}

/**
 * Server-side implementation of the manager's workspace host (Layer 2S glue):
 * a dispatch is just "wake a room for one turn" (same primitive as scheduled execute tasks) tagged source="dispatch".
 */
export function createWorkspaceHost(deps: WorkspaceHostDeps): WorkspaceHost {
  const { kernel, engine, activeTurnHub } = deps;
  return {
    dispatch(req) {
      const model = engine.getActiveModelInfo().model;
      const run = activeTurnHub.createRun(req.targetRoomId, req.text, undefined, model, {
        source: "dispatch",
      });
      let settled = false;
      const settle = (result: { ok: boolean; preview: string }) => {
        if (settled) return;
        settled = true;
        try {
          req.onSettled(result);
        } catch {
          // receipt bookkeeping must never throw into the turn pipeline
        }
      };
      void engine
        .sendMessage(req.targetRoomId, req.text, (ev) => activeTurnHub.pushEvent(run, ev), {
          signal: run.abortController.signal,
          userMessageMeta: req.meta,
        })
        .then((result) => {
          settle({ ok: true, preview: result.assistantMessage?.content || "" });
        })
        .catch((err) => {
          const message = (err as Error).message || String(err);
          activeTurnHub.failRun(run, message);
          settle({ ok: false, preview: message });
        })
        .finally(() => {
          activeTurnHub.markRunSettled(run);
        });
    },
    isRoomBusy(roomId) {
      return activeTurnHub.listActiveTurnStatuses().some((item) => item.roomId === roomId);
    },
    async requestApproval(input) {
      const res = await engine.authManager.requestOneShotApproval({
        roomId: input.roomId,
        toolName: input.toolName,
        title: input.title,
        detail: input.detail,
        reason: input.reason,
      });
      return { allowed: res.allowed };
    },
    afterRoomMutation(roomId, kind) {
      if (kind === "archived") {
        deps.terminateRoomBackgroundWork(roomId, "room_archived", { force: true });
      } else if (kind === "cleared") {
        deps.terminateRoomBackgroundWork(roomId, "room_cleared", { force: true, clearSessionGrants: true });
      } else if (kind === "deleted") {
        deps.terminateRoomBackgroundWork(roomId, "room_deleted", { force: true, clearSessionGrants: true });
      }
      const room = kernel.getRoom(roomId);
      if (room && kind !== "deleted") {
        deps.emitRoomUpdated(room);
      } else {
        deps.emitRoomDeleted?.(roomId);
      }
    },
    afterRoomMessagesChanged(roomId, room) {
      deps.emitRoomMessagesUpdated?.(roomId, room ?? kernel.getRoom(roomId) ?? undefined);
    },
    dailyBudget: () => resolveDailyBudget(engine),
    createdEmployeeDefaultPreset: () =>
      engine.authManager.getPolicy().governance?.createdEmployeeDefaultPreset ?? "inherit",
    createdEmployeeDefaultLlm: () => engine.authManager.getPolicy().governance?.createdEmployeeDefaultLlm ?? null,
    supportsRoomLlmEffort: deps.supportsRoomLlmEffort,
    fixedRoutes: () => engine.authManager.getPolicy().governance?.fixedRoutes ?? [],
  };
}
