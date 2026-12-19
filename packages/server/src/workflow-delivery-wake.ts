import type { WorkflowDeliveryWake } from "./workflow-runner.js";

type WakeKey = Pick<WorkflowDeliveryWake, "projectRoomId" | "runId" | "attemptId">;

interface DeliveryWakeDependencies {
  getSettlement(roomId: string): Promise<void> | undefined;
  isActive(item: WorkflowDeliveryWake): boolean;
  deliver(item: WorkflowDeliveryWake): Promise<void>;
  onFailure(item: WorkflowDeliveryWake, error: unknown): void;
}

/** Keep queued and executing attempts in the same per-room FIFO. */
export class WorkflowDeliveryWakeQueue {
  private readonly rooms = new Map<string, Map<string, WorkflowDeliveryWake>>();

  constructor(private readonly deps: DeliveryWakeDependencies) {}

  private key(item: WakeKey) {
    return `merge:${item.runId}:${item.attemptId}`;
  }

  isPending(item: WakeKey): boolean {
    return this.rooms.get(item.projectRoomId)?.has(this.key(item)) ?? false;
  }

  enqueue(item: WorkflowDeliveryWake): void {
    const key = this.key(item);
    const existing = this.rooms.get(item.projectRoomId);
    if (existing) {
      if (!existing.has(key)) existing.set(key, item);
      return;
    }
    const pending = new Map([[key, item]]);
    this.rooms.set(item.projectRoomId, pending);
    // Authorization and the audit notice are saved before any delivery turn begins.
    queueMicrotask(() => void this.drain(item.projectRoomId, pending));
  }

  private async drain(roomId: string, pending: Map<string, WorkflowDeliveryWake>) {
    for (const [key, item] of pending) {
      try {
        let settlement: Promise<void> | undefined;
        while ((settlement = this.deps.getSettlement(roomId))) await settlement;
        if (this.deps.isActive(item)) await this.deps.deliver(item);
      } catch (error) {
        // Dispatch can fail after Git side effects. Leave recovery to the owner's decision.
        this.deps.onFailure(item, error);
      } finally {
        pending.delete(key);
      }
    }
    this.rooms.delete(roomId);
  }
}
