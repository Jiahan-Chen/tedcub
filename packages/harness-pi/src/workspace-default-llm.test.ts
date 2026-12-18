import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { HarnessAuthManager } from "@chat-sop/harness-auth";
import { SopKernel } from "@chat-sop/sop-kernel";
import { executeWorkspaceTool, type WorkspaceHost } from "./workspace-tool.js";

const options = { rolloverSoftTokenLimit: 12000, rolloverWindowTurns: 8 };
const mimo = { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" };

function setup(t: TestContext, orchestrate: "allow" | "ask" = "allow") {
  const dataDir = mkdtempSync(join(tmpdir(), "tedcub-workspace-default-llm-"));
  const kernel = new SopKernel({ dataDir, ...options });
  t.after(() => {
    kernel.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const manager = kernel.createPersona({ name: "Manager", role: "Fixture", systemPrompt: "Fixture" });
  const actor = kernel.openDirectChatForPersona(manager.id).room;
  kernel.updateRoom(actor.id, {
    authState: { preset: "full-auto", capabilities: { orchestrate }, updatedAt: actor.createdAt },
  });
  const auth = new HarnessAuthManager({ dataDir, approvalTimeoutMs: 20 });
  let approval: ReturnType<HarnessAuthManager["requestOneShotApproval"]> | undefined;
  const host: WorkspaceHost = {
    dispatch() { assert.fail("Unexpected dispatch"); },
    isRoomBusy: () => false,
    dailyBudget: () => 30,
    createdEmployeeDefaultLlm: () => auth.getPolicy().governance?.createdEmployeeDefaultLlm ?? null,
    createdEmployeeDefaultPreset: () => "workspace",
    requestApproval: (input) => {
      approval = auth.requestOneShotApproval(input);
      return approval;
    },
  };
  const create = (name: string, preferredLlm?: Parameters<typeof executeWorkspaceTool>[2]["preferredLlm"]) =>
    executeWorkspaceTool(kernel, actor.id, { action: "create", name, preferredLlm }, host);
  return { dataDir, kernel, auth, host, create, approval: () => approval };
}

test("workspace create persists the default and allows explicit override or follow-global", async (t) => {
  const { dataDir, kernel, host, create } = setup(t);
  const result = await create("Default");
  assert.equal(result.ok, true);
  assert.match(result.text, /xiaomi\/mimo-v2\.6-pro/);
  const room = kernel.listRooms().find((entry) => entry.name === "Default");
  assert.ok(room);
  assert.match(result.text, new RegExp(room.id));
  assert.equal(room.authState?.preset, "workspace");
  const reader = new SopKernel({ dataDir, ...options });
  try {
    assert.deepEqual(reader.getRoom(room.id)?.preferredLlm, mimo);
  } finally {
    reader.dispose();
  }

  assert.equal((await create("Override", { mode: "gemini-cli", model: "gemini-4-neon-high" })).ok, true);
  assert.deepEqual(kernel.listRooms().find((entry) => entry.name === "Override")?.preferredLlm,
    { mode: "gemini-cli", model: "gemini-4-neon", effort: "high" });
  assert.match((await create("Global", null)).text, /跟随全局默认/);
  delete host.createdEmployeeDefaultLlm;
  assert.equal((await create("Legacy host")).ok, true);
  for (const name of ["Global", "Legacy host"]) {
    const created = kernel.listRooms().find((entry) => entry.name === name);
    assert.ok(created);
    assert.equal(created.preferredLlm, undefined);
  }
});

test("workspace create validates before approval; denial and timeout leave no persona or room", async (t) => {
  const { kernel, auth, create, approval } = setup(t, "ask");
  const count = kernel.listRooms().length;
  const personas = kernel.listPersonas().length;
  assert.equal((await create("Invalid", { mode: "bad", model: "x" })).ok, false);
  assert.deepEqual(auth.listPending(), []);

  for (const name of ["Denied", "Timed out", "Approved"]) {
    assert.match((await create(name)).text, /审批/);
    assert.equal(kernel.listRooms().length, count);
    assert.equal(kernel.listPersonas().length, personas);
    const [request] = auth.listPending();
    if (name === "Denied") auth.resolveRequest(request.requestId, "deny");
    if (name === "Approved") {
      auth.updatePolicy({ governance: { createdEmployeeDefaultLlm: null } });
      auth.resolveRequest(request.requestId, "allow_once");
    }
    if (name === "Timed out") await setTimeout(40);
    const expected = name === "Denied" ? "deny_user" : name === "Timed out" ? "deny_timeout" : "allow_once";
    assert.equal((await approval())?.decision, expected);
    await setImmediate();
    if (name !== "Approved") {
      assert.equal(kernel.listRooms().length, count);
      assert.equal(kernel.listPersonas().length, personas);
      assert.equal(auth.resolveRequest(request.requestId, "allow_once"), false);
    }
  }

  const room = kernel.listRooms().find((entry) => entry.name === "Approved");
  assert.ok(room);
  assert.equal(room.preferredLlm, undefined);
  assert.equal(kernel.listRooms().length, count + 1);
  assert.equal(kernel.listPersonas().length, personas + 1);
});
