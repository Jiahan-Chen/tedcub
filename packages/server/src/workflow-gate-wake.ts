import type { WorkflowRunnerDeps } from "./workflow-runner.js";

export type PendingGateWake = Parameters<NonNullable<WorkflowRunnerDeps["wakeProjectBotForGate"]>>[0];

interface GateWakeDependencies {
  getSettlement(roomId: string): Promise<void> | undefined;
  isActive(item: PendingGateWake): boolean;
  deliver(item: PendingGateWake): Promise<void>;
  onError(item: PendingGateWake, error: unknown): void;
  retryDelay?: () => Promise<void>;
}

/** One FIFO consumer per room. Stale decisions are checked after the previous turn exits. */
export class WorkflowGateWakeQueue {
  private readonly pending = new Map<string, PendingGateWake[]>();
  private readonly draining = new Set<string>();
  private readonly delivered = new Map<string, string>();

  constructor(private readonly deps: GateWakeDependencies) {}

  enqueue(item: PendingGateWake): void {
    if (!this.deps.isActive(item) || this.delivered.get(item.runId) === item.gate.gateId) return;
    const queue = this.pending.get(item.projectRoomId) ?? [];
    if (queue.some((entry) => entry.runId === item.runId && entry.gate.gateId === item.gate.gateId)) return;
    queue.push(item);
    this.pending.set(item.projectRoomId, queue);
    if (!this.draining.has(item.projectRoomId)) void this.drain(item.projectRoomId, queue);
  }

  forget(runId: string, gateId?: string): void {
    if (!gateId || this.delivered.get(runId) === gateId) this.delivered.delete(runId);
  }

  private async drain(roomId: string, queue: PendingGateWake[]): Promise<void> {
    this.draining.add(roomId);
    try {
      let attempts = 0;
      while (queue.length) {
        const settlement = this.deps.getSettlement(roomId);
        if (settlement) {
          await settlement;
          continue;
        }
        const item = queue[0]!;
        if (this.deps.isActive(item)) {
          try {
            await this.deps.deliver(item);
            if (this.deps.isActive(item)) this.delivered.set(item.runId, item.gate.gateId);
          } catch (error) {
            if (this.deps.isActive(item)) {
              if (++attempts < 3) {
                await (this.deps.retryDelay?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 1000)));
                continue;
              }
              this.deps.onError(item, error);
            }
          }
        }
        queue.shift();
        attempts = 0;
      }
    } finally {
      this.pending.delete(roomId);
      this.draining.delete(roomId);
    }
  }
}

// Business rejections get one correction in the original delivery. Transport
// failures still propagate to the queue's bounded retry handler.
export async function deliverGateDecision(
  submit: (correction?: string) => Promise<{ ok: boolean; statusCode: number; message: string }>,
  allowedChoices: () => readonly string[] | undefined,
  stop: () => Promise<void>,
): Promise<void> {
  let result = await submit();
  const allowed = allowedChoices();
  if (result.ok || !allowed) return;
  if (result.statusCode === 409 || result.statusCode === 400) {
    result = await submit(`${result.message} 当前允许动作：${allowed.join("、")}。`);
  }
  if (!result.ok && allowedChoices()) await stop();
}
