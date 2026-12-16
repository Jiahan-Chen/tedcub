import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HarnessAuthManager } from "@chat-sop/harness-auth";
import type { ChatSopEngine } from "@chat-sop/harness-pi";
import { SopKernel } from "@chat-sop/sop-kernel";
import { ActiveTurnHub } from "./active-turns.js";
import { buildScheduledExecuteTriggerText, SchedulerRunner } from "./scheduler-runner.js";

test("SchedulerRunner propagates fixed-route userMessageMeta and re-validates fixedRoutes at execution time", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-sched-runner-"));
  try {
    const kernel = new SopKernel({
      dataDir: tmpDir,
      rolloverSoftTokenLimit: 12000,
      rolloverWindowTurns: 8,
    });
    const authManager = new HarnessAuthManager({ dataDir: tmpDir });
    const activeTurnHub = new ActiveTurnHub();

    const pA = kernel.createPersona({ name: "主管A", role: "PM", avatar: "📋", systemPrompt: "A" });
    const pB = kernel.createPersona({ name: "主管B", role: "Dev", avatar: "🛠️", systemPrompt: "B" });
    const mgrA = kernel.openDirectChatForPersona(pA.id).room;
    const mgrB = kernel.openDirectChatForPersona(pB.id).room;
    kernel.updateRoom(mgrA.id, {
      authState: {
        preset: "full-auto",
        capabilities: { orchestrate: "allow" },
        updatedAt: new Date().toISOString(),
      },
    });
    kernel.updateRoom(mgrB.id, {
      authState: {
        preset: "full-auto",
        capabilities: { orchestrate: "allow" },
        updatedAt: new Date().toISOString(),
      },
    });

    authManager.updatePolicy({
      governance: {
        dispatchDailyBudget: 30,
        defaultManagerMode: "allow",
        createdEmployeeDefaultPreset: "inherit",
        fixedRoutes: [{ fromRoomId: mgrA.id, toRoomId: mgrB.id }],
      },
    });

    const sendCalls: Array<{
      roomId: string;
      text: string;
      options?: { personaId?: string; userMessageMeta?: Record<string, unknown> };
    }> = [];

    const mockEngine = {
      authManager,
      getActiveModelInfo: () => ({ model: "demo-model" }),
      async sendMessage(
        roomId: string,
        text: string,
        onEvent?: (ev: unknown) => void,
        options?: { personaId?: string; userMessageMeta?: Record<string, unknown> },
      ) {
        sendCalls.push({ roomId, text, options });
        const result = {
          room: kernel.getRoom(roomId)!,
          assistantMessage: {
            id: "msg_1",
            role: "assistant" as const,
            content: "已收到固定路由定时移交",
            personaId: pB.id,
            personaName: pB.name,
            personaAvatar: pB.avatar,
            createdAt: new Date().toISOString(),
          },
        };
        onEvent?.({ type: "done", result });
        return result;
      },
    } as unknown as ChatSopEngine;

    const runner = new SchedulerRunner({
      kernel,
      engine: mockEngine,
      activeTurnHub,
    });

    const task = kernel.createScheduledTask({
      title: "固定路由定时任务",
      mode: "execute",
      roomId: mgrB.id,
      kind: "once",
      delaySeconds: 300,
      prompt: "执行定时移交任务",
      createdBy: "ai",
      fixedRoute: true,
      fromRoomId: mgrA.id,
      fromPersonaName: pA.name,
      routeChain: [mgrA.id, mgrB.id],
      routeHop: 1,
    });

    const triggerText = buildScheduledExecuteTriggerText(task, Date.now());
    assert.match(triggerText, /固定路由移交（来自 主管A）/);
    assert.match(triggerText, new RegExp(`${mgrA.id} -> ${mgrB.id}`));

    // Run while route is active -> succeeds and passes userMessageMeta
    const res1 = await runner.runTaskNow(task.id);
    assert.equal(res1.started, true);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].roomId, mgrB.id);
    assert.deepEqual(sendCalls[0].options?.userMessageMeta, {
      fixedRoute: true,
      fromRoomId: mgrA.id,
      fromPersonaName: pA.name,
      routeChain: [mgrA.id, mgrB.id],
      routeHop: 1,
    });

    // Revoke route in governance, create a fresh task, and verify execution is blocked at runtime
    authManager.updatePolicy({
      governance: {
        dispatchDailyBudget: 30,
        defaultManagerMode: "allow",
        createdEmployeeDefaultPreset: "inherit",
        fixedRoutes: [],
      },
    });
    const task2 = kernel.createScheduledTask({
      title: "已撤销的固定路由定时任务",
      mode: "execute",
      roomId: mgrB.id,
      kind: "once",
      delaySeconds: 300,
      prompt: "should be blocked",
      createdBy: "ai",
      fixedRoute: true,
      fromRoomId: mgrA.id,
      fromPersonaName: pA.name,
      routeChain: [mgrA.id, mgrB.id],
      routeHop: 1,
    });

    const res2 = await runner.runTaskNow(task2.id);
    assert.equal(res2.started, true);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(sendCalls.length, 1); // sendMessage was NOT called
    const task2After = kernel.getScheduledTask(task2.id)!;
    assert.equal(task2After.lastRunStatus, "error");
    assert.match(task2After.lastError || "", /目标是主管房间，禁止互相派单/);

    runner.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
