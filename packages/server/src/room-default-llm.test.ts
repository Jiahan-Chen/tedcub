import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { ChatSopEngine, parseAgyModelsTsv, providerSupportsRoomEffort } from "@chat-sop/harness-pi";
import { SopKernel, THINKING_EFFORTS, type VirtualRoom } from "@chat-sop/sop-kernel";
import { normalizeAgyModels } from "./llm-catalog.js";
import { mountRoomCreationRoutes } from "./room-creation.js";

const mimo = { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" };
const override = { mode: "gemini-cli", model: "gemini-4-neon-xhigh" };
const normalizedOverride = { mode: "gemini-cli", model: "gemini-4-neon", effort: "xhigh" };
const options = { rolloverSoftTokenLimit: 12000, rolloverWindowTurns: 8 };

function setup(
  t: TestContext,
  effortSupported: Parameters<typeof mountRoomCreationRoutes>[1]["effortSupported"] =
    (mode, _model, effort) => mode === "gemini-cli" && effort === "xhigh",
) {
  const dataDir = mkdtempSync(join(tmpdir(), "tedcub-room-default-llm-"));
  const kernel = new SopKernel({ dataDir, ...options });
  t.after(() => {
    kernel.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const engine = new ChatSopEngine(kernel, { mode: "demo", model: "global-demo" });
  const app = new Hono();
  const emitted: VirtualRoom[] = [];
  mountRoomCreationRoutes(app, {
    kernel,
    authManager: engine.authManager,
    emitRoomUpdated: (room) => emitted.push(room),
    effortSupported,
  });

  const persona = (name: string) => kernel.createPersona({ name, role: "Fixture", systemPrompt: "Fixture" });
  const post = (path: string, body: object = {}) =>
    app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const create = async (path: string, status: number, body?: object): Promise<VirtualRoom> => {
    const res = await post(path, body);
    assert.equal(res.status, status);
    return (await res.json()).room;
  };
  return { dataDir, kernel, engine, emitted, persona, post, create };
}

test("all HTTP creation routes persist MiMo, including with the module disabled", async (t) => {
  const { dataDir, kernel, engine, emitted, persona, create } = setup(t);
  const user = persona("Direct");
  const member = persona("Group member");
  const direct = await create(`/api/personas/${user.id}/open-direct`, 200);
  const room = await create("/api/rooms", 201, { name: "Room" });
  const group = await create("/api/groups", 201, { personaIds: [member.id] });
  assert.deepEqual(emitted.map((event) => event.id), [room.id, group.id]);
  assert.ok(kernel.listRooms().some((entry) =>
    entry.parentGroupId === group.id && entry.primaryPersonaId === member.id && entry.preferredLlm === undefined));

  const reloaded = new SopKernel({ dataDir, ...options });
  try {
    for (const created of [direct, room, group]) {
      assert.deepEqual(created.preferredLlm, mimo);
      assert.deepEqual(reloaded.getRoom(created.id)?.preferredLlm, mimo);
    }
  } finally {
    reloaded.dispose();
  }

  assert.equal((await engine.resolveTurnLlmConfig(direct.id)).mode, "demo");
  const configured = await engine.updateLlmConfig({
    mode: "openai-compatible", model: "another-global-model", baseUrl: "http://127.0.0.1:1/v1",
  });
  assert.equal(configured.applied, true);
  assert.equal((await engine.resolveTurnLlmConfig()).model, "another-global-model");
  assert.equal((await engine.resolveTurnLlmConfig(direct.id)).model, mimo.model);
  assert.equal((await engine.updateLlmConfig({ mode: "demo" })).applied, true);
  assert.equal((await engine.resolveTurnLlmConfig()).model, "demo-local");
  assert.equal((await engine.resolveTurnLlmConfig(direct.id)).model, mimo.model);
});

test("delegated group turns only inherit enabled modules and preserve explicit model choices", async (t) => {
  const { kernel, engine, persona, create } = setup(t);
  const member = persona("Delegated member");
  const baseUrl = "http://127.0.0.1:1/v1";
  const disabled = await engine.updateProviderModule("openai-compatible", { enabled: false, baseUrl });
  assert.equal(disabled.applied, true);
  assert.equal(disabled.module?.enabled, false);
  const group = await create("/api/groups", 201, { personaIds: [member.id] });
  assert.deepEqual(group.preferredLlm, mimo);
  assert.equal((await engine.resolveTurnLlmConfig(group.id)).model, "demo-local");
  engine.setModelCapabilityResolver(() => ({ contextWindow: 12000 }));
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(String(url), `${baseUrl}/chat/completions`);
    const { model } = JSON.parse(String(init.body));
    requests.push(model);
    const completion = {
      id: "fixture", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, finish_reason: "stop", delta: { role: "assistant", content: "ok" } }],
    };
    return new Response(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const resolve = engine.resolveTurnLlmConfig.bind(engine);
  const selections: string[] = [];
  t.mock.method(engine, "resolveTurnLlmConfig", async (...args: Parameters<typeof resolve>) => {
    const config = await resolve(...args);
    selections.push(config.model);
    return config;
  });

  const send = (llmOverride?: NonNullable<Parameters<ChatSopEngine["sendMessage"]>[3]>["llmOverride"]) =>
    engine.sendMessage(group.id, "Hello", undefined, { personaId: member.id, llmOverride });

  await send();
  assert.deepEqual(selections, ["demo-local"]);
  assert.deepEqual(requests, []);

  const explicit = { mode: "openai-compatible", model: "explicit-turn-model" } as const;
  await send(explicit);
  assert.deepEqual(requests, [explicit.model]);

  const enabled = await engine.updateProviderModule("openai-compatible", { enabled: true, defaultModel: "another-default" });
  assert.equal(enabled.applied, true);
  assert.equal((await engine.updateLlmConfig({ mode: "demo" })).applied, true);
  await send();
  assert.deepEqual(requests, [explicit.model, mimo.model]);

  const direct = kernel.ensureDirectRoomForPersona(member.id, group.id);
  const memberModel = { mode: "openai-compatible", model: "member-model" };
  kernel.updateRoom(direct.id, { preferredLlm: memberModel });
  await send();
  await send(explicit);
  assert.deepEqual(requests, [explicit.model, mimo.model, memberModel.model, explicit.model]);
  assert.deepEqual(kernel.getRoom(group.id)?.preferredLlm, mimo);
});

test("first observe-only opening binds once and workflow stage rooms use their assigned model", async (t) => {
  const { kernel, persona, create } = setup(t);
  const member = persona("Observed");
  const route = `/api/personas/${member.id}/open-direct`;
  const [first, next] = await Promise.all([
    create(route, 200, { observeOnly: true }),
    create(route, 200),
  ]);
  assert.equal(first.id, next.id);
  assert.deepEqual(first.preferredLlm, mimo);
  assert.deepEqual(next.preferredLlm, mimo);
  assert.equal(kernel.listRooms().filter((room) => room.primaryPersonaId === member.id).length, 1);

  const assignedModel = { mode: "codex-cli", model: "stage-model", effort: "high" } as const;
  const stageRoom = kernel.createWorkflowStageSubRoom({
    projectRoomId: first.id,
    runId: "wf_fixture",
    stage: "backend",
    attempt: 1,
    title: "Backend stage",
    role: "Developer",
    systemPrompt: "Fixture",
    authState: { preset: "workspace", updatedAt: first.createdAt },
    assignedModel,
  });
  assert.deepEqual(kernel.getRoom(stageRoom.id)?.preferredLlm, assignedModel);
});

test("existing direct rooms keep their preference across reopening, observe-only and unarchiving", async (t) => {
  const { kernel, engine, persona, create, post } = setup(t);
  const legacy = persona("Legacy");
  const existing = kernel.openDirectChatForPersona(legacy.id).room;
  const route = `/api/personas/${legacy.id}/open-direct`;
  assert.equal((await create(route, 200)).preferredLlm, undefined);
  const configured = { mode: "openai-compatible", model: "different/model" };
  kernel.updateRoom(existing.id, { preferredLlm: configured, archived: true });
  engine.authManager.updatePolicy({ governance: { createdEmployeeDefaultLlm: null } });
  const reopened = await create(route, 200, { observeOnly: true });
  assert.equal(reopened.id, existing.id);
  assert.equal(reopened.archived, false);
  assert.deepEqual(reopened.preferredLlm, configured);
  assert.equal((await create(`/api/personas/${persona("Follow global").id}/open-direct`, 200)).preferredLlm, undefined);
  assert.equal((await post("/api/personas/missing/open-direct")).status, 404);
});

test("room and group requests support overrides and null, and reject invalid selections before writing", async (t) => {
  const { kernel, engine, persona, post, create } = setup(t);
  for (const path of ["/api/rooms", "/api/groups"]) {
    const body = { personaIds: [persona(path).id] };
    const count = kernel.listRooms().length;
    for (const preferredLlm of [
      { mode: "invalid", model: "model" },
      { mode: "openai-compatible", model: "x".repeat(201) },
      { mode: "gemini-cli", model: "model", effort: "high" },
    ]) {
      const res = await post(path, { ...body, preferredLlm });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /^Invalid preferredLlm/);
    }
    assert.equal(kernel.listRooms().length, count);
    assert.deepEqual((await create(path, 201, { ...body, preferredLlm: override })).preferredLlm, normalizedOverride);
    assert.equal((await create(path, 201, { ...body, preferredLlm: null })).preferredLlm, undefined);
  }

  engine.authManager.updatePolicy({ governance: { createdEmployeeDefaultLlm: null } });
  assert.equal((await create("/api/rooms", 201)).preferredLlm, undefined);
  assert.equal((await create("/api/groups", 201, { personaIds: [persona("Global group").id] })).preferredLlm, undefined);
  assert.equal((await post("/api/groups", { personaIds: [] })).status, 400);
});

test("room creation stores advertised Antigravity efforts from both selection formats", async (t) => {
  const rows = THINKING_EFFORTS.map((effort) => `new-model-${effort}\tNew Model (${effort})`);
  const catalog = normalizeAgyModels(parseAgyModelsTsv([...rows, "high-only-high\tHigh Only (High)"].join("\n")));
  const { dataDir, kernel, post, create } = setup(t, (mode, model, effort) => {
    const advertised = catalog.find(({ id }) => id === model);
    return providerSupportsRoomEffort(mode, effort) && (!advertised || advertised.effortLevels.includes(effort));
  });
  const mode = "gemini-cli";
  const count = kernel.listRooms().length;
  for (const selection of [
    { mode, model: "high-only", effort: "ultra" },
    { mode, model: "high-only-ultra" },
    { mode, model: "new-model", effort: "invalid" },
  ]) {
    const result = await post("/api/rooms", { preferredLlm: selection });
    assert.equal(result.status, 400);
    assert.deepEqual(await result.json(), { error: "Invalid preferredLlm.effort" });
  }
  assert.equal(kernel.listRooms().length, count);

  const created = [];
  for (const effort of THINKING_EFFORTS) {
    const preference = { mode, model: "new-model", effort };
    for (const selection of [preference, { mode, model: `new-model-${effort}` }]) {
      const room = await create("/api/rooms", 201, { preferredLlm: selection });
      assert.deepEqual(room.preferredLlm, preference);
      created.push({ id: room.id, preference });
    }
  }
  const reloaded = new SopKernel({ dataDir, ...options });
  try {
    for (const { id, preference } of created) {
      assert.deepEqual(reloaded.getRoom(id)?.preferredLlm, preference);
    }
  } finally {
    reloaded.dispose();
  }
});
