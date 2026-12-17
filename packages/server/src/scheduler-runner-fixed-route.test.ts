import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HarnessAuthManager } from "@chat-sop/harness-auth";
import type { ChatSopEngine } from "@chat-sop/harness-pi";
import { SopKernel } from "@chat-sop/sop-kernel";
import { ActiveTurnHub } from "./active-turns.js";
import { buildScheduledExecuteTriggerText, SchedulerRunner, type SchedulerTriggeredEvent } from "./scheduler-runner.js";

test("SchedulerRunner revalidates fixed routes, preserves the chain and budgets employee uplinks", async (t) => {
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
    const notifications: SchedulerTriggeredEvent[] = [];
    runner.subscribeTriggered((event) => {
      if (event.mode === "notify") notifications.push(event);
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
      viaFixedRoute: true,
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

    // A newly created employee uses the wildcard policy without changing room permissions.
    const project = kernel.createPersona({ name: "项目 bot", role: "员工", avatar: "🤖", systemPrompt: "项目" });
    const employee = kernel.openDirectChatForPersona(project.id).room;
    const wildcard = [{ fromRoomId: "*:user", toRoomId: mgrB.id }, { fromRoomId: "*:user", toRoomId: mgrA.id }];
    authManager.updatePolicy({
      governance: { ...authManager.getPolicy().governance!, dispatchDailyBudget: 1, fixedRoutes: wildcard },
    });
    const createUplink = (roomId: string, mode: "notify" | "execute" = "execute") => kernel.createScheduledTask({
      title: "项目汇报",
      mode,
      roomId,
      kind: "interval",
      intervalSeconds: 300,
      prompt: "项目结果",
      createdBy: "ai",
      fixedRoute: true,
      fromRoomId: employee.id,
      routeChain: [employee.id, roomId],
      routeHop: 1,
    });
    const uplink = createUplink(mgrB.id);
    const overBudget = createUplink(mgrA.id, "notify");
    await Promise.all([runner.runTaskNow(uplink.id), runner.runTaskNow(overBudget.id)]);
    assert.equal(sendCalls.length, 2);
    assert.deepEqual(sendCalls[1].options?.userMessageMeta, {
      fixedRoute: true,
      viaFixedRoute: true,
      fromRoomId: employee.id,
      routeChain: [employee.id, mgrB.id],
      routeHop: 1,
    });
    assert.match(sendCalls[1].text, /员工上行汇报/);
    assert.equal(kernel.getScheduledTask(uplink.id)?.lastRunStatus, "ok");
    assert.match(kernel.getScheduledTask(overBudget.id)?.lastError || "", /每日上行.*上限/);
    assert.deepEqual(kernel.getRoomMessagesWindow(mgrA.id).messages, []);

    const tomorrow = new Date();
    tomorrow.setHours(24, 0, 0, 0);
    t.mock.timers.enable({ apis: ["Date"], now: tomorrow });
    await runner.runTaskNow(overBudget.id);
    assert.equal(kernel.getScheduledTask(overBudget.id)?.lastRunStatus, "ok");
    const [reminder] = kernel.getRoomMessagesWindow(mgrA.id).messages;
    assert.equal(reminder.role, "system");
    assert.equal(reminder.personaId, undefined);
    assert.equal(reminder.personaName, undefined);
    assert.match(reminder.content, /员工上行汇报.*项目 bot/s);
    assert.match(reminder.content, /项目结果/);
    assert.equal(reminder.meta?.kind, "client_notice");
    assert.equal(reminder.meta?.fromRoomId, employee.id);
    assert.equal(reminder.meta?.viaFixedRoute, true);
    assert.deepEqual(reminder.meta?.routeChain, [employee.id, mgrA.id]);
    t.mock.timers.reset();

    const revokedNotification = createUplink(mgrB.id, "notify");
    authManager.updatePolicy({
      governance: { ...authManager.getPolicy().governance!, dispatchDailyBudget: 30, fixedRoutes: [] },
    });
    await runner.runTaskNow(revokedNotification.id);
    assert.equal(kernel.getScheduledTask(revokedNotification.id)?.lastRunStatus, "error");
    assert.deepEqual(kernel.getRoomMessagesWindow(mgrB.id).messages, []);

    const ownReminder = kernel.createScheduledTask({
      mode: "notify", roomId: mgrA.id, kind: "once", delaySeconds: 60,
      prompt: "本房提醒内容", createdBy: "ai",
    });
    await runner.runTaskNow(ownReminder.id);
    const { messages } = kernel.getRoomMessagesWindow(mgrA.id);
    const ownMessage = messages.find(({ meta }) => meta && "scheduledTaskId" in meta && meta.scheduledTaskId === ownReminder.id)!;
    assert.equal(ownMessage.role, "assistant");
    assert.equal(ownMessage.personaId, pA.id);
    assert.match(ownMessage.content, /定时提醒.*本房提醒内容/s);
    assert.deepEqual(notifications.map(({ taskId, roomId, personaId }) => ({ taskId, roomId, personaId })), [
      { taskId: overBudget.id, roomId: mgrA.id, personaId: undefined },
      { taskId: ownReminder.id, roomId: mgrA.id, personaId: pA.id },
    ]);
    const { userMessage, context } = kernel.preTurn(mgrA.id, "继续处理我的任务");
    assert.deepEqual(context.windowMessages.map(({ id, role }) => ({ id, role })), [
      { id: ownMessage.id, role: "assistant" },
      { id: userMessage.id, role: "user" },
    ]);

    runner.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
