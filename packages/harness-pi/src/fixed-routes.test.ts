import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { FixedRouteRule } from "@chat-sop/harness-auth";
import { SopKernel } from "@chat-sop/sop-kernel";
import { handleTedcubMcpRequest } from "./mcp-bridge.js";
import { advanceRouteChain, canOrganize, canRead, canWake, readActiveRouteChain } from "./room-access.js";
import { executeTedcubScheduleTool } from "./schedule-tool.js";
import { createNativeSopTools, resolveToolProfile } from "./tools.js";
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

    // 1. Employee cannot wake a manager without a matching route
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

test("all-user uplinks authorize current and new employees without granting read or management access", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-uplink-"));
  try {
    const kernel = createTestKernel(tmpDir);
    const { mgrA, mgrB, mgrC, emp1 } = createTestRooms(kernel);
    const fixedRoutes = [
      { fromRoomId: "*:user", toRoomId: mgrA.id },
      { fromRoomId: emp1.id, toRoomId: mgrB.id },
    ];
    const options = { fixedRoutes, routeChain: [] };
    const expected = { ok: true, viaFixedRoute: true };
    assert.deepEqual(canWake(kernel, emp1.id, mgrA.id, options), expected);
    assert.deepEqual(canWake(kernel, emp1.id, mgrB.id, options), expected);

    const persona = kernel.createPersona({ name: "新项目", role: "员工", avatar: "🤖", systemPrompt: "新项目" });
    const newEmployee = kernel.openDirectChatForPersona(persona.id).room;
    assert.deepEqual(canWake(kernel, newEmployee.id, mgrA.id, options), expected);
    assert.equal(canWake(kernel, newEmployee.id, mgrB.id, options).ok, false);
    assert.equal(canWake(kernel, emp1.id, mgrC.id, options).ok, false);
    assert.equal(canWake(kernel, mgrB.id, mgrA.id, options).ok, false);
    assert.equal(canWake(kernel, undefined, mgrA.id, options).ok, false);
    assert.equal(canWake(kernel, emp1.id, newEmployee.id, {
      fixedRoutes: [...fixedRoutes, { fromRoomId: "*:user", toRoomId: newEmployee.id }],
    }).ok, false);
    assert.deepEqual(canWake(kernel, emp1.id, emp1.id, options), { ok: true });
    assert.equal(canRead(kernel, emp1.id, mgrA.id), false);
    assert.equal(canRead(kernel, emp1.id, newEmployee.id), false);
    assert.equal(canRead(kernel, emp1.id, emp1.id), true);
    assert.equal(canOrganize(kernel, emp1.id, mgrA.id), false);
    assert.equal(canOrganize(kernel, emp1.id, newEmployee.id), false);
    assert.equal(canOrganize(kernel, emp1.id, emp1.id), true);

    const { host, dispatches } = createMockHost(() => fixedRoutes);
    for (const action of ["list", "create", "organize", "dispatch"]) {
      assert.equal((await executeWorkspaceTool(kernel, emp1.id, { action }, host)).ok, false);
    }
    assert.equal((await executeWorkspaceTool(kernel, mgrA.id, {
      action: "dispatch", target: emp1.id, instruction: "开始任务",
    }, host)).ok, true);
    kernel.preTurn(emp1.id, dispatches[0].text, { userMessageMeta: dispatches[0].meta });
    const report = { action: "create", roomId: mgrA.id, prompt: "汇报", delaySeconds: 60 };
    const bounce = executeTedcubScheduleTool(kernel, emp1.id, report, undefined, { fixedRoutes });
    assert.equal(bounce.ok, false);
    assert.match(bounce.text, /已在当前路由链/);
    const continuation = executeTedcubScheduleTool(kernel, emp1.id, {
      ...report, roomId: emp1.id,
    }, undefined, { fixedRoutes });
    assert.equal(continuation.ok, true);
    assert.deepEqual(kernel.listScheduledTasks({ roomId: emp1.id })[0].routeChain, [mgrA.id, emp1.id]);
    const overLimit = canWake(kernel, emp1.id, mgrB.id, {
      fixedRoutes, routeChain: [mgrA.id, emp1.id], maxHops: 1,
    });
    assert.equal(overLimit.ok, false);
    assert.match(overLimit.reason || "", /2\/1 跳/);

    kernel.preTurn(emp1.id, "独立的新任务");
    const mcpResponse = handleTedcubMcpRequest(kernel, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "tedcub_schedule", arguments: report },
    }, { defaultRoomId: emp1.id, workspaceHost: host });
    assert.equal(mcpResponse.status, 200);
    assert.notEqual((mcpResponse.body as { result?: { isError?: boolean } }).result?.isError, true);
    const [task] = kernel.listScheduledTasks({ roomId: mgrA.id });
    assert.equal(task.fixedRoute, true);
    assert.equal(task.fromRoomId, emp1.id);
    assert.deepEqual(task.routeChain, [emp1.id, mgrA.id]);
    assert.equal(task.routeHop, 1);
    const crossRoomSelfCheck = executeTedcubScheduleTool(kernel, emp1.id, {
      ...report, purpose: "self_check",
    }, undefined, options);
    assert.equal(crossRoomSelfCheck.ok, false);
    assert.match(crossRoomSelfCheck.text, /跨房汇报请使用 user_task/);
    for (const action of ["pause", "resume", "update", "delete"]) {
      assert.equal(executeTedcubScheduleTool(kernel, newEmployee.id, { action, taskId: task.id }, undefined, options).ok, false);
    }
    assert.equal(executeTedcubScheduleTool(kernel, emp1.id, { action: "pause", taskId: task.id }, undefined, options).ok, true);
    assert.equal(kernel.getScheduledTask(task.id)?.status, "paused");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("editing an employee schedule inherits the active route with or without roomId", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-uplink-edit-"));
  try {
    const kernel = createTestKernel(tmpDir);
    const { mgrA, mgrB, mgrC, emp1 } = createTestRooms(kernel);
    const fixedRoutes = [
      { fromRoomId: "*:user", toRoomId: mgrB.id },
      { fromRoomId: mgrB.id, toRoomId: mgrA.id },
    ];
    const { host, dispatches } = createMockHost(() => fixedRoutes);
    for (const explicitTarget of [false, true]) {
      kernel.preTurn(emp1.id, "新建周期汇报");
      const created = executeTedcubScheduleTool(kernel, emp1.id, {
        action: "create", roomId: mgrB.id, prompt: "每周汇报", intervalSeconds: 300,
      }, undefined, { fixedRoutes });
      assert.equal(created.ok, true);
      const task = kernel.listScheduledTasks({ roomId: mgrB.id }).at(-1)!;
      assert.deepEqual(task.routeChain, [emp1.id, mgrB.id]);

      const dispatched = await executeWorkspaceTool(kernel, mgrA.id, {
        action: "dispatch", target: emp1.id, instruction: "更新周期汇报",
      }, host);
      assert.equal(dispatched.ok, true);
      const { text, meta } = dispatches.at(-1)!;
      kernel.preTurn(emp1.id, text, { userMessageMeta: meta });
      const edit = {
        action: "update", taskId: task.id, prompt: "更新进展", intervalSeconds: 600,
        ...(explicitTarget ? { roomId: mgrB.id } : {}),
      };
      assert.equal(executeTedcubScheduleTool(kernel, emp1.id, edit, undefined, { fixedRoutes }).ok, true);
      const updated = kernel.getScheduledTask(task.id)!;
      assert.equal(updated.intervalSeconds, 600);
      assert.equal(updated.fromRoomId, emp1.id);
      assert.equal(updated.fixedRoute, true);
      assert.deepEqual(updated.routeChain, [mgrA.id, emp1.id, mgrB.id]);
      assert.equal(updated.routeHop, 2);
      assert.match(canWake(kernel, mgrB.id, mgrA.id, {
        fixedRoutes, routeChain: updated.routeChain,
      }).reason || "", /已在当前路由链/);

      kernel.preTurn(emp1.id, "主人独立调整汇报时间");
      assert.equal(executeTedcubScheduleTool(kernel, emp1.id, edit, undefined, { fixedRoutes }).ok, true);
      const independent = kernel.getScheduledTask(task.id)!;
      assert.deepEqual(independent.routeChain, updated.routeChain);
      assert.equal(independent.routeHop, updated.routeHop);

      const loop = executeTedcubScheduleTool(kernel, emp1.id, edit, undefined, {
        fixedRoutes, routeChain: [mgrB.id, emp1.id],
      });
      assert.equal(loop.ok, false);
      assert.match(loop.text, /已在当前路由链/);
      const overLimit = executeTedcubScheduleTool(kernel, emp1.id, edit, undefined, {
        fixedRoutes, routeChain: [mgrC.id, emp1.id], maxHops: 2,
      });
      assert.equal(overLimit.ok, false);
      assert.match(overLimit.text, /3\/2 跳/);
      assert.deepEqual(kernel.getScheduledTask(task.id), independent);
      kernel.deleteScheduledTask(task.id);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("native report requests in a new employee chat expose only the needed scheduler tool", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-uplink-tools-"));
  try {
    const kernel = createTestKernel(tmpDir);
    const { mgrA, mgrB } = createTestRooms(kernel);
    kernel.updateRoom(mgrB.id, { name: "产品经理" });
    const persona = kernel.createPersona({ name: "新项目", role: "员工", avatar: "🤖", systemPrompt: "新项目" });
    const employee = kernel.openDirectChatForPersona(persona.id).room;
    const { host } = createMockHost(() => [{ fromRoomId: "*:user", toRoomId: mgrB.id }]);
    const nativeToolsFor = (userText: string, enableScheduler = true) => createNativeSopTools(kernel, employee.id, {
      profile: resolveToolProfile(userText, employee),
      userText,
      enableScheduler,
      workspaceHost: host,
    });
    const casual = nativeToolsFor("早上好").map((tool) => tool.name);
    const reportTools = nativeToolsFor("请向产品经理汇报进展");
    const schedule = reportTools.find((tool) => tool.name === "tedcub_schedule");
    assert.ok(schedule);
    assert.ok(schedule.description.includes(`{"roomId":"${mgrB.id}","name":"产品经理"}`));
    assert.ok(!schedule.description.includes(mgrA.id));
    assert.deepEqual(reportTools.map((tool) => tool.name).filter((name) => name !== "tedcub_schedule"), casual);
    assert.ok(!casual.includes("tedcub_schedule"));
    assert.ok(!casual.includes("tedcub_workspace"));
    assert.deepEqual(nativeToolsFor("请向产品经理汇报进展", false).map((tool) => tool.name), casual);
    assert.ok(nativeToolsFor("Please report our progress to the project manager").some((tool) => tool.name === "tedcub_schedule"));
    const response = await schedule.execute("report", {
      action: "create", roomId: mgrB.id, prompt: "已完成本周验证", mode: "notify", delaySeconds: 60,
    });
    assert.equal(response.details.ok, true);
    const [task] = kernel.listScheduledTasks({ roomId: mgrB.id });
    assert.equal(task.fromRoomId, employee.id);
    assert.deepEqual(task.routeChain, [employee.id, mgrB.id]);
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

    // Retargeting a task to an employee clears the whitelist marker and preserves its source chain.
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
    assert.equal(afterRetarget.fromRoomId, mgrA.id);
    assert.deepEqual(afterRetarget.routeChain, [mgrA.id, emp1.id]);
    assert.equal(afterRetarget.routeHop, 1);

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
