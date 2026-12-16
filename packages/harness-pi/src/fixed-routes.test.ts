import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { FixedRouteRule } from "@chat-sop/harness-auth";
import { SopKernel } from "@chat-sop/sop-kernel";
import { handleTedcubMcpRequest } from "./mcp-bridge.js";
import { advanceRouteChain, canRead, canWake, readActiveRouteChain } from "./room-access.js";
import { executeTedcubScheduleTool } from "./schedule-tool.js";
import { executeWorkspaceTool, type WorkspaceHost } from "./workspace-tool.js";

function createTestKernel(dataDir: string): SopKernel {
  return new SopKernel({
    dataDir,
    rolloverSoftTokenLimit: 12000,
    rolloverWindowTurns: 8,
  });
}

function createTestRooms(kernel: SopKernel) {
  const mkRoom = (name: string, tier: "sudo" | "user") => {
    const p = kernel.createPersona({
      name,
      role: tier === "sudo" ? "主管" : "员工",
      avatar: "🤖",
      systemPrompt: `${name} prompt`,
    });
    const room = kernel.openDirectChatForPersona(p.id).room;
    kernel.updateRoom(room.id, {
      authState: {
        preset: tier === "sudo" ? "full-auto" : "readonly",
        capabilities: { orchestrate: tier === "sudo" ? "allow" : "deny" },
        updatedAt: new Date().toISOString(),
      },
    });
    return kernel.getRoom(room.id)!;
  };
  return {
    mgrA: mkRoom("主管A", "sudo"),
    mgrB: mkRoom("主管B", "sudo"),
    mgrC: mkRoom("主管C", "sudo"),
    mgrD: mkRoom("主管D", "sudo"),
    mgrE: mkRoom("主管E", "sudo"),
    emp1: mkRoom("员工1", "user"),
  };
}

function createMockHost(
  fixedRoutesRef: () => FixedRouteRule[],
  maxHops = 3,
): {
  host: WorkspaceHost;
  dispatches: Array<Parameters<WorkspaceHost["dispatch"]>[0]>;
} {
  const dispatches: Array<Parameters<WorkspaceHost["dispatch"]>[0]> = [];
  const host: WorkspaceHost = {
    dispatch(req) {
      dispatches.push(req);
    },
    isRoomBusy: () => false,
    requestApproval: async () => ({ allowed: true }),
    dailyBudget: () => 30,
    fixedRoutes: fixedRoutesRef,
    maxRouteHops: () => maxHops,
  };
  return { host, dispatches };
}

test("canWake enforces employee restrictions, fixedRoutes whitelist, cycle detection, and hop limit", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-canwake-"));
  try {
    const kernel = createTestKernel(tmpDir);
    const { mgrA, mgrB, mgrC, mgrD, mgrE, emp1 } = createTestRooms(kernel);

    const routes: FixedRouteRule[] = [
      { fromRoomId: mgrA.id, toRoomId: mgrB.id },
      { fromRoomId: mgrB.id, toRoomId: mgrC.id },
      { fromRoomId: mgrC.id, toRoomId: mgrD.id },
      { fromRoomId: mgrD.id, toRoomId: mgrE.id },
    ];

    // 1. Employee cannot wake other rooms even if routes exist
    const empWake = canWake(kernel, emp1.id, mgrA.id, { fixedRoutes: routes });
    assert.equal(empWake.ok, false);

    // 2. Manager waking employee works without fixedRoutes
    const mgrToEmp = canWake(kernel, mgrA.id, emp1.id, { fixedRoutes: [] });
    assert.equal(mgrToEmp.ok, true);
    assert.equal(mgrToEmp.viaFixedRoute, false);

    // 3. Manager -> Manager blocked when no matching fixedRoutes entry
    const unwhitelisted = canWake(kernel, mgrA.id, mgrB.id, { fixedRoutes: [] });
    assert.equal(unwhitelisted.ok, false);
    assert.equal(unwhitelisted.reason, "目标是主管房间，禁止互相派单（防回音循环）。");

    // Reverse direction still blocked
    const reverseBlocked = canWake(kernel, mgrB.id, mgrA.id, { fixedRoutes: routes });
    assert.equal(reverseBlocked.ok, false);
    assert.equal(reverseBlocked.reason, "目标是主管房间，禁止互相派单（防回音循环）。");

    // 4. Manager -> Manager allowed via fixedRoutes
    const allowed = canWake(kernel, mgrA.id, mgrB.id, { fixedRoutes: routes });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.viaFixedRoute, true);

    // 5. Loop circuit breaker: target already in routeChain
    const loopBlocked = canWake(kernel, mgrA.id, mgrB.id, {
      fixedRoutes: routes,
      routeChain: [mgrB.id, mgrA.id],
    });
    assert.equal(loopBlocked.ok, false);
    assert.match(loopBlocked.reason || "", /固定路由防回音熔断.*已在当前路由链/);

    // 6. Hop-limit circuit breaker (default maxHops = 3)
    const hop3Ok = canWake(kernel, mgrC.id, mgrD.id, {
      fixedRoutes: routes,
      routeChain: [mgrA.id, mgrB.id, mgrC.id],
    });
    assert.equal(hop3Ok.ok, true);
    assert.equal(hop3Ok.viaFixedRoute, true);

    const hop4Blocked = canWake(kernel, mgrD.id, mgrE.id, {
      fixedRoutes: routes,
      routeChain: [mgrA.id, mgrB.id, mgrC.id, mgrD.id],
    });
    assert.equal(hop4Blocked.ok, false);
    assert.match(hop4Blocked.reason || "", /路由跳数超出上限（4\/3 跳）/);

    // Custom maxHops
    const customMax2Blocked = canWake(kernel, mgrB.id, mgrC.id, {
      fixedRoutes: routes,
      routeChain: [mgrA.id, mgrB.id],
      maxHops: 1,
    });
    assert.equal(customMax2Blocked.ok, false);
    assert.match(customMax2Blocked.reason || "", /2\/1 跳/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tedcub_workspace fixed-route dispatch avoids supervisor/receipt binding, propagates routeChain, and resets on manual user turn", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-ws-fixed-"));
  try {
    const kernel = createTestKernel(tmpDir);
    const { mgrA, mgrB, mgrC, mgrD, mgrE, emp1 } = createTestRooms(kernel);
    const routes: FixedRouteRule[] = [
      { fromRoomId: mgrA.id, toRoomId: mgrB.id },
      { fromRoomId: mgrB.id, toRoomId: mgrC.id },
      { fromRoomId: mgrC.id, toRoomId: mgrD.id },
      { fromRoomId: mgrD.id, toRoomId: mgrE.id },
    ];
    const { host, dispatches } = createMockHost(() => routes, 3);

    // A -> B fixed-route handoff
    const resAB = await executeWorkspaceTool(
      kernel,
      mgrA.id,
      {
        action: "dispatch",
        target: mgrB.id,
        instruction: "请主管B继续推进第一阶段方案",
        reason: "跨主管固定路由",
      },
      host,
    );
    assert.equal(resAB.ok, true);
    assert.match(resAB.text, /固定路由同级移交/);
    assert.equal(dispatches.length, 1);
    const callAB = dispatches[0];
    assert.equal(callAB.targetRoomId, mgrB.id);
    assert.equal(callAB.meta.fixedRoute, true);
    assert.deepEqual(callAB.meta.routeChain, [mgrA.id, mgrB.id]);
    assert.equal(callAB.meta.routeHop, 1);
    assert.match(callAB.text, /固定路由移交/);
    assert.match(callAB.text, /不需要向移交方汇报回执/);

    // Must NOT overwrite target manager's supervisorRoomId or bind pendingDispatchReport
    const targetBAfter = kernel.getRoom(mgrB.id)!;
    assert.equal(targetBAfter.supervisorRoomId, undefined);
    assert.equal(targetBAfter.pendingDispatchReport, undefined);
    assert.equal(canRead(kernel, mgrB.id, mgrA.id), true);

    // Settling a successful fixed-route handoff must NOT write dispatch_receipt into mgrA
    callAB.onSettled({ ok: true, preview: "done" });
    const mgrAMsgs = kernel.getRoomMessagesWindow(mgrA.id, { limit: 20 }).messages;
    assert.equal(
      mgrAMsgs.some((m) => m.meta?.workspaceEvent === "dispatch_receipt"),
      false,
    );
    assert.equal(
      mgrAMsgs.some((m) => m.meta?.workspaceEvent === "dispatch_out" && m.meta?.fixedRoute === true),
      true,
    );

    // Simulate mgrB receiving the dispatched turn user message with meta.routeChain via preTurn
    kernel.preTurn(mgrB.id, callAB.text, {
      userMessageMeta: {
        source: "dispatch",
        fromRoomId: mgrA.id,
        fixedRoute: true,
        routeChain: [mgrA.id, mgrB.id],
        routeHop: 1,
      },
    });
    assert.deepEqual(readActiveRouteChain(kernel, mgrB.id), [mgrA.id, mgrB.id]);

    // B -> C inherits routeChain [A, B] -> [A, B, C] (hop 2)
    const resBC = await executeWorkspaceTool(
      kernel,
      mgrB.id,
      { action: "dispatch", target: mgrC.id, instruction: "转交主管C" },
      host,
    );
    assert.equal(resBC.ok, true);
    assert.equal(dispatches.length, 2);
    assert.deepEqual(dispatches[1].meta.routeChain, [mgrA.id, mgrB.id, mgrC.id]);
    assert.equal(dispatches[1].meta.routeHop, 2);

    // Simulate C -> D (hop 3) and then D -> E blocked (hop 4 > 3)
    kernel.preTurn(mgrC.id, dispatches[1].text, {
      userMessageMeta: {
        source: "dispatch",
        fixedRoute: true,
        routeChain: [mgrA.id, mgrB.id, mgrC.id],
        routeHop: 2,
      },
    });
    const resCD = await executeWorkspaceTool(
      kernel,
      mgrC.id,
      { action: "dispatch", target: mgrD.id, instruction: "转交主管D" },
      host,
    );
    assert.equal(resCD.ok, true);
    assert.deepEqual(dispatches[2].meta.routeChain, [mgrA.id, mgrB.id, mgrC.id, mgrD.id]);
    assert.equal(dispatches[2].meta.routeHop, 3);

    kernel.preTurn(mgrD.id, dispatches[2].text, {
      userMessageMeta: {
        source: "dispatch",
        fixedRoute: true,
        routeChain: [mgrA.id, mgrB.id, mgrC.id, mgrD.id],
        routeHop: 3,
      },
    });
    const resDE = await executeWorkspaceTool(
      kernel,
      mgrD.id,
      { action: "dispatch", target: mgrE.id, instruction: "尝试第4跳" },
      host,
    );
    assert.equal(resDE.ok, false);
    assert.match(resDE.text, /路由跳数超出上限（4\/3 跳）/);

    // A fresh manual human message in mgrB resets the routeChain
    kernel.preTurn(mgrB.id, "主人亲自下达的新任务");
    assert.deepEqual(readActiveRouteChain(kernel, mgrB.id), []);
    const resBCRestart = await executeWorkspaceTool(
      kernel,
      mgrB.id,
      { action: "dispatch", target: mgrC.id, instruction: "重新发给C" },
      host,
    );
    assert.equal(resBCRestart.ok, true);
    assert.deepEqual(dispatches[3].meta.routeChain, [mgrB.id, mgrC.id]);
    assert.equal(dispatches[3].meta.routeHop, 1);

    // Employee dispatch still binds supervisorRoomId, pendingDispatchReport, and records dispatch_receipt
    const resEmp = await executeWorkspaceTool(
      kernel,
      mgrA.id,
      { action: "dispatch", target: emp1.id, instruction: "普通员工任务" },
      host,
    );
    assert.equal(resEmp.ok, true);
    const empAfter = kernel.getRoom(emp1.id)!;
    assert.equal(empAfter.supervisorRoomId, mgrA.id);
    assert.equal(empAfter.pendingDispatchReport?.requestedByRoomId, mgrA.id);
    dispatches[4].onSettled({ ok: true, preview: "emp done" });
    const mgrAMsgsAfterEmp = kernel.getRoomMessagesWindow(mgrA.id, { limit: 30 }).messages;
    assert.equal(
      mgrAMsgsAfterEmp.some(
        (m) => m.meta?.workspaceEvent === "dispatch_receipt" && m.meta?.targetRoomId === emp1.id,
      ),
      true,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tedcub_schedule shares canWake gate, propagates routeChain across MCP bridge, and clears fixedRoute metadata when retargeted", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-sched-fixed-"));
  try {
    const kernel = createTestKernel(tmpDir);
    const { mgrA, mgrB, mgrC, emp1 } = createTestRooms(kernel);
    const routes: FixedRouteRule[] = [
      { fromRoomId: mgrA.id, toRoomId: mgrB.id },
      { fromRoomId: mgrB.id, toRoomId: mgrC.id },
    ];
    const { host } = createMockHost(() => routes, 3);

    // Denied without fixedRoutes
    const denied = executeTedcubScheduleTool(
      kernel,
      mgrA.id,
      {
        action: "create",
        title: "未放行跨主管调度",
        mode: "execute",
        roomId: mgrB.id,
        kind: "once",
        delaySeconds: 60,
        prompt: "ping",
      },
      undefined,
      { fixedRoutes: [] },
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.text, "目标是主管房间，禁止互相派单（防回音循环）。");

    // Allowed with fixedRoutes via handleTedcubMcpRequest
    const mcpCreated = handleTedcubMcpRequest(
      kernel,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "tedcub_schedule",
          arguments: {
            action: "create",
            title: "固定路由定时移交",
            mode: "execute",
            roomId: mgrB.id,
            kind: "once",
            delaySeconds: 60,
            prompt: "执行下游检查",
          },
        },
      },
      { defaultRoomId: mgrA.id, workspaceHost: host },
    );
    assert.equal(mcpCreated.status, 200);
    const body = mcpCreated.body as { result?: { isError?: boolean } };
    assert.notEqual(body.result?.isError, true);

    const tasks = kernel.listScheduledTasks({ roomId: mgrB.id });
    assert.equal(tasks.length, 1);
    const task = tasks[0];
    assert.equal(task.fixedRoute, true);
    assert.equal(task.fromRoomId, mgrA.id);
    assert.deepEqual(task.routeChain, [mgrA.id, mgrB.id]);
    assert.equal(task.routeHop, 1);

    // Simulate mgrB's active turn inheriting routeChain from scheduled wake
    kernel.preTurn(mgrB.id, "定时触发", {
      userMessageMeta: {
        fixedRoute: true,
        fromRoomId: mgrA.id,
        routeChain: [mgrA.id, mgrB.id],
        routeHop: 1,
      },
    });
    const nextCreated = executeTedcubScheduleTool(
      kernel,
      mgrB.id,
      {
        action: "create",
        title: "继续移交C",
        mode: "execute",
        roomId: mgrC.id,
        kind: "once",
        delaySeconds: 60,
        prompt: "step 2",
      },
      undefined,
      { fixedRoutes: routes, maxHops: 3 },
    );
    assert.equal(nextCreated.ok, true);
    const cTask = kernel.listScheduledTasks({ roomId: mgrC.id })[0];
    assert.equal(cTask.fixedRoute, true);
    assert.deepEqual(cTask.routeChain, [mgrA.id, mgrB.id, mgrC.id]);
    assert.equal(cTask.routeHop, 2);

    // Loop / maxHops check in schedule tool
    const hopBlocked = executeTedcubScheduleTool(
      kernel,
      mgrB.id,
      {
        action: "create",
        title: "超跳数定时",
        mode: "execute",
        roomId: mgrC.id,
        kind: "once",
        delaySeconds: 60,
        prompt: "blocked",
      },
      undefined,
      { fixedRoutes: routes, maxHops: 1 },
    );
    assert.equal(hopBlocked.ok, false);
    assert.match(hopBlocked.text, /路由跳数超出上限（2\/1 跳）/);

    // Updating prompt only preserves fixedRoute metadata
    const promptUpdated = executeTedcubScheduleTool(
      kernel,
      mgrA.id,
      { action: "update", taskId: task.id, prompt: "更新后的提示词" },
      undefined,
      { fixedRoutes: routes },
    );
    assert.equal(promptUpdated.ok, true);
    const afterPromptUpdate = kernel.getScheduledTask(task.id)!;
    assert.equal(afterPromptUpdate.fixedRoute, true);
    assert.deepEqual(afterPromptUpdate.routeChain, [mgrA.id, mgrB.id]);

    // Retargeting task to employee (or self) clears fixedRoute metadata
    const retargeted = executeTedcubScheduleTool(
      kernel,
      mgrA.id,
      { action: "update", taskId: task.id, roomId: emp1.id },
      undefined,
      { fixedRoutes: routes },
    );
    assert.equal(retargeted.ok, true);
    const afterRetarget = kernel.getScheduledTask(task.id)!;
    assert.equal(afterRetarget.roomId, emp1.id);
    assert.equal(afterRetarget.fixedRoute, undefined);
    assert.equal(afterRetarget.fromRoomId, undefined);
    assert.equal(afterRetarget.routeChain, undefined);
    assert.equal(afterRetarget.routeHop, undefined);

    // advanceRouteChain sanity check
    assert.deepEqual(advanceRouteChain([], "r1", "r2"), { routeChain: ["r1", "r2"], routeHop: 1 });
    assert.deepEqual(advanceRouteChain(["r0", "r1"], "r1", "r2"), {
      routeChain: ["r0", "r1", "r2"],
      routeHop: 2,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
