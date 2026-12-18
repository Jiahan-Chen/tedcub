import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChatSopEngine, CodexAppServerDaemon, disposeAllCodexAppServerDaemons } from "@chat-sop/harness-pi";
import { SopKernel } from "@chat-sop/sop-kernel";
import { buildContextTelemetry } from "./context-telemetry.js";

function requestOutputBudget(request: { max_tokens?: number; max_completion_tokens?: number }) {
  const { max_tokens, max_completion_tokens } = request;
  assert.notEqual(max_tokens === undefined, max_completion_tokens === undefined);
  return max_completion_tokens ?? max_tokens;
}

test("Pi sends exact gateway efforts and persists the last tool-loop step usage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tedcub-effort-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests: Array<Parameters<typeof requestOutputBudget>[0] & { model: string; reasoning_effort: string }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.match(String(url), /\/v1\/chat\/completions$/);
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const first = requests.length === 1;
    const completion = {
      id: "fixture", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, finish_reason: first ? "tool_calls" : "stop",
        delta: first ? { role: "assistant", tool_calls: [{
          index: 0, id: "fixture_tool", type: "function",
          function: { name: "fixture_unknown_tool", arguments: "{}" },
        }] } : { role: "assistant", content: "ok" },
      }],
      usage: {
        prompt_tokens: first ? 90 : 60,
        prompt_tokens_details: { cached_tokens: first ? 60 : 0 },
        completion_tokens: 2,
        total_tokens: first ? 92 : 62,
      },
    };
    return new Response(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const kernel = new SopKernel({ dataDir: dir, rolloverSoftTokenLimit: 60000, rolloverWindowTurns: 6 });
  t.after(() => kernel.dispose());
  const engine = new ChatSopEngine(kernel, {
    mode: "openai-compatible", model: "deepseek/deepseek-flash", baseUrl: "http://127.0.0.1:1/v1",
  });
  const persona = kernel.createPersona({ name: "Fixture", role: "Test", avatar: "T", systemPrompt: "A test persona." });
  const room = kernel.openDirectChatForPersona(persona.id).room;
  engine.setModelCapabilityResolver(() => ({ contextWindow: 1000 }));
  kernel.updateRoom(room.id, {
    preferredLlm: { mode: "openai-compatible", model: "deepseek/deepseek-flash", effort: "none" },
  });
  assert.equal(kernel.getRoom(room.id)?.preferredLlm?.effort, "none");
  const done = await engine.sendMessage(room.id, "Hello");
  assert.equal(done.assistantMessage.content.trim(), "ok");
  assert.deepEqual(requests.map((req) => req.reasoning_effort), ["none", "none"]);
  assert.deepEqual(requests.map(requestOutputBudget), [16384, 16384]);
  const seg = kernel.getActiveSegmentMeta(room.id);
  const telemetry = buildContextTelemetry(seg, 1000, 60000);
  assert.equal(telemetry.promptTokens, 60);
  assert.equal(telemetry.cacheHitRate, 0);
  assert.equal(telemetry.segmentCacheHitRate, 0.4);
  assert.equal(telemetry.isEstimated, false);

  await engine.sendMessage(room.id, "Hello again", undefined, {
    llmOverride: { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-flash", effort: "max" },
  });
  assert.equal(requests.at(-1)?.model, "xiaomi/mimo-v2.6-flash");
  assert.equal(requests.at(-1)?.reasoning_effort, "max");

  for (const [limit, chatBudget, summaryBudget] of [
    [undefined, 16384, 8192],
    [2.5, 16384, 8192],
    [4096, 4096, 4096],
    [8192, 8192, 8192],
    [131072, 32000, 8192],
  ] as const) {
    const model = "xiaomi/mimo-v2.6-pro";
    kernel.updateRoom(room.id, { preferredLlm: { mode: "openai-compatible", model, effort: "max" } });
    engine.setModelCapabilityResolver((config) => config.model === model ? { maxOutputTokens: limit } : undefined);
    assert.equal((await engine.resolveTurnLlmConfig(room.id)).maxOutputTokens, limit);
    const chat = await engine.sendMessage(room.id, "Check the output budget");
    assert.equal(chat.assistantMessage.content.trim(), "ok");
    const chatRequest = requests.at(-1)!;
    assert.equal(chatRequest.model, model);
    assert.equal(chatRequest.reasoning_effort, "max");
    assert.equal(requestOutputBudget(chatRequest), chatBudget);

    const summary = await engine.generateSummaryBaton(room.id, { mode: "auto", forceRefresh: true });
    assert.equal(summary.generatedBy, "llm");
    assert.equal(requestOutputBudget(requests.at(-1)!), summaryBudget);
  }

  engine.setModelCapabilityResolver(() => ({ maxOutputTokens: 4096 }));
  const rollover = kernel.forceRollover(room.id);
  const baton = await engine.attachRolloverBatonIfEnabled(room.id, rollover, undefined, { awaitLlm: true });
  assert.equal(baton.carryoverBatonSource, "llm");
  assert.equal(requestOutputBudget(requests.at(-1)!), 4096);
});

const codexSelection = { mode: "codex-cli", model: "gpt-5.3-codex", effort: "high" } as const;
const kernelOptions = { rolloverSoftTokenLimit: 60000, rolloverWindowTurns: 6 };

test("Pi uses the fallback provider's own output limit after a rejected primary request", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "tedcub-fallback-budget-"));
  const kernel = new SopKernel({ dataDir, ...kernelOptions });
  t.after(() => {
    kernel.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const primary = "http://127.0.0.1:1/v1";
  const fallback = "http://127.0.0.1:2/v1";
  const requests: Array<{ url: string; model: string; budget: number | undefined }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url: String(url), model: body.model, budget: requestOutputBudget(body) });
    if (String(url) === `${primary}/chat/completions`) {
      return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
    }
    assert.equal(String(url), `${fallback}/chat/completions`);
    const chunk = {
      id: "fixture", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, finish_reason: "stop", delta: { role: "assistant", content: "Fallback complete." } }],
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  });

  const engine = new ChatSopEngine(kernel, { mode: "ninerouter", model: "primary" });
  // A ready gateway fixture avoids starting or probing any local service.
  engine["nineRouterState"] = { running: true, managedByTedcub: false, baseUrl: primary, apiKey: "fixture", models: [] };
  assert.equal((await engine.updateProviderModule("openai-compatible", {
    enabled: true, baseUrl: fallback, apiKey: "fixture", defaultModel: "small-model",
  })).applied, true);
  assert.equal((await engine.setFallbackModule("openai-compatible")).applied, true);
  engine.setModelCapabilityResolver(({ mode, model, baseUrl }) =>
    mode === "openai-compatible" && model === "small-model" && baseUrl === fallback
      ? { maxOutputTokens: 4096 }
      : undefined,
  );

  const persona = kernel.createPersona({ name: "Fixture", role: "Test", avatar: "T", systemPrompt: "A test persona." });
  const room = kernel.openDirectChatForPersona(persona.id).room;
  const result = await engine.sendMessage(room.id, "Check automatic fallback");
  assert.match(result.assistantMessage.content, /Fallback complete\.$/);
  assert.deepEqual(requests, [
    { url: `${primary}/chat/completions`, model: "primary", budget: 16384 },
    { url: `${fallback}/chat/completions`, model: "small-model", budget: 4096 },
  ]);
});

test("draft room creation stores the selected effort and splits legacy Antigravity variants", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "tedcub-draft-effort-"));
  const kernel = new SopKernel({ dataDir, ...kernelOptions });
  t.after(() => {
    kernel.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  for (const selection of [codexSelection, { mode: "gemini-cli", model: "gemini-4-neon-xhigh" }] as const) {
    const engine = new ChatSopEngine(kernel, selection);
    const expected = selection.mode === "codex-cli" ? codexSelection
      : { mode: "gemini-cli", model: "gemini-4-neon", effort: "xhigh" };
    const stop = new Error("The first-turn selection was captured");
    const snapshot = t.mock.method(engine, "sendMessage", async (...args: Parameters<ChatSopEngine["sendMessage"]>) => {
      const [roomId, , , options] = args;
      const { mode, model, effort } = await engine.resolveTurnLlmConfig(roomId, options?.llmOverride);
      assert.deepEqual({ mode, model, effort }, expected);
      throw stop;
    });
    let roomId = "";
    await assert.rejects(engine.sendDraftMessage("Draft fixture", (event) => {
      if (event.type === "room_created") {
        roomId = event.room.id;
        assert.deepEqual(event.room.preferredLlm, expected);
      }
    }), stop);
    assert.equal(snapshot.mock.callCount(), 1);
    const reloaded = new SopKernel({ dataDir, ...kernelOptions });
    try {
      assert.deepEqual(reloaded.getRoom(roomId)?.preferredLlm, expected);
      const other = new ChatSopEngine(reloaded, selection);
      await other.updateLlmConfig({ mode: "demo" });
      assert.equal((await other.resolveTurnLlmConfig()).effort, undefined);
      const { mode, model, effort } = await other.resolveTurnLlmConfig(roomId);
      assert.deepEqual({ mode, model, effort }, expected);
    } finally {
      reloaded.dispose();
    }
  }
});

test("Codex counts both model steps once across duplicates, resumed turns and segment rollover", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "tedcub-codex-usage-"));
  const kernel = new SopKernel({ dataDir, ...kernelOptions });
  t.after(() => {
    disposeAllCodexAppServerDaemons();
    kernel.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  t.mock.method(CodexAppServerDaemon.prototype, "ensureReady", async () => {});
  const wire = CodexAppServerDaemon.prototype as unknown as {
    writeJson(payload: { id: number; method: string; params: Record<string, unknown> }): void;
    handleLine(line: string): void;
  };
  let turnNumber = 0;
  let threadNumber = 0;
  const sentEfforts: unknown[] = [];
  const counters = (inputTokens: number, cachedInputTokens: number) =>
    ({ inputTokens, cachedInputTokens, outputTokens: 0, totalTokens: inputTokens });
  t.mock.method(wire, "writeJson", function (this: typeof wire, { id, method, params }: Parameters<typeof wire.writeJson>[0]) {
    const send = (message: object) => this.handleLine(JSON.stringify(message));
    const reply = (result: object) => send({ id, result });
    const usage = (threadId: string, turnId: string, input: number, cache: number, lastInput: number, lastCache: number) =>
      send({
        method: "thread/tokenUsage/updated",
        params: { threadId, turnId, tokenUsage: {
          total: counters(input, cache), last: counters(lastInput, lastCache), modelContextWindow: 1000,
        } },
      });
    if (method === "thread/start" || method === "thread/resume") {
      const threadId = method === "thread/start" ? `thread-${++threadNumber}` : String(params.threadId);
      reply({ thread: { id: threadId } });
      if (method === "thread/resume" && turnNumber === 1) usage(threadId, "turn-1", 150, 60, 60, 0);
      return;
    }
    assert.equal(method, "turn/start");
    const threadId = String(params.threadId);
    const turnId = `turn-${++turnNumber}`;
    sentEfforts.push(params.effort);
    const emitTurn = () => {
      if (turnNumber === 1) {
        usage(threadId, turnId, 90, 60, 90, 60);
        usage(threadId, turnId, 90, 60, 90, 60);
        usage(threadId, turnId, 150, 60, 60, 0);
        usage(threadId, turnId, 90, 60, 90, 60);
        usage(threadId, turnId, 150, 60, 60, 0);
      } else if (turnNumber === 2) {
        usage(threadId, "turn-1", 150, 60, 60, 0);
        usage(threadId, turnId, 150, 60, 60, 0);
        usage(threadId, turnId, 200, 80, 50, 20);
      } else if (turnNumber === 3) {
        usage(threadId, turnId, 240, 90, 40, 10);
        usage(threadId, turnId, 270, 90, 30, 0);
      } else {
        usage(threadId, turnId, 30, 15, 30, 15);
      }
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: "OK" } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    };
    reply({ turn: { id: turnId } });
    if (turnNumber === 3) emitTurn(); // Same stdio read as the reply, before the caller resumes.
    else setImmediate(emitTurn);
  });
  const previousBinary = process.env.CODEX_CLI_BIN;
  process.env.CODEX_CLI_BIN = process.execPath;
  t.after(() => {
    if (previousBinary === undefined) delete process.env.CODEX_CLI_BIN;
    else process.env.CODEX_CLI_BIN = previousBinary;
  });
  const engine = new ChatSopEngine(kernel, codexSelection);
  const { room } = await engine.sendDraftMessage("Run fixture");
  const telemetry = () => buildContextTelemetry(kernel.getActiveSegmentMeta(room.id), 1000, 60000);
  assert.equal(telemetry().promptTokens, 60);
  assert.equal(telemetry().segmentCacheHitRate, 0.4);
  assert.equal(telemetry().segmentInputTokens, 150);
  assert.equal(telemetry().segmentCacheReadTokens, 60);
  await engine.updateLlmConfig({ mode: "demo" });
  await engine.sendMessage(room.id, "Resume fixture");
  assert.equal(telemetry().promptTokens, 50);
  assert.equal(telemetry().segmentInputTokens, 200);
  assert.equal(telemetry().segmentCacheReadTokens, 80);
  disposeAllCodexAppServerDaemons();
  await engine.sendMessage(room.id, "Resume without replay");
  assert.equal(telemetry().promptTokens, 30);
  assert.equal(telemetry().segmentInputTokens, 270);
  assert.equal(telemetry().segmentCacheReadTokens, 90);
  kernel.forceRollover(room.id);
  await engine.sendMessage(room.id, "Next segment");
  assert.equal(threadNumber, 2);
  assert.equal(telemetry().segmentInputTokens, 30);
  assert.equal(telemetry().segmentCacheReadTokens, 15);
  assert.deepEqual(sentEfforts, ["high", "high", "high", "high"]);
});
