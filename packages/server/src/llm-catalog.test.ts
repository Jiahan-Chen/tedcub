import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmCatalog, normalizeAgyModels, parseModelMetadata } from "./llm-catalog.js";
import { resolveAgyModel, splitAgyModel } from "@chat-sop/sop-kernel";

test("Antigravity legacy selections round-trip and only advertised variants are selected", () => {
  const ids = ["gemini-4-neon-high", "gemini-4-neon-low", "gemini-pro-orchestrator"];
  const [neon, orchestrator] = normalizeAgyModels(ids);
  assert.deepEqual(neon.effortLevels, ["low", "high"]);
  assert.equal(neon.effortModelMap?.high, "gemini-4-neon-high");
  assert.deepEqual(orchestrator.effortLevels, []);
  assert.deepEqual(splitAgyModel(ids[0]), { model: "gemini-4-neon", effort: "high" });
  assert.equal(resolveAgyModel("gemini-4-neon", "high", ids), ids[0]);
  assert.equal(resolveAgyModel("gemini-4-neon", "xhigh", ids), ids[1]);
  assert.equal(resolveAgyModel("gemini-4-neon-high", undefined, ids), ids[0]);
  assert.equal(resolveAgyModel("unlisted-custom", undefined, ids), "unlisted-custom");
});

test("model metadata preserves explicit empty levels and Codex extended efforts", () => {
  const models = parseModelMetadata([
    { id: "mimo", reasoning: true, reasoning_levels: [] },
    { slug: "codex", default_reasoning_level: "ultra", context_window: 272000,
      supported_reasoning_levels: [{ effort: "ultra" }, { effort: "persistent" }, { effort: "max" }, { effort: "invalid" }] },
  ]);
  assert.deepEqual(models[0].effortLevels, []);
  assert.deepEqual(models[1].effortLevels, ["ultra", "persistent", "max"]);
  assert.equal(models[1].defaultEffort, "ultra");
  assert.equal(models[1].contextWindow, 272000);
});

test("the gateway catalog shares a refresh, caches capabilities and falls back to presets", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.pathname, "/v1/models");
    return Response.json({ data: [
      { id: "xiaomi/mimo-v2.6-pro", reasoning: true, reasoning_levels: [], context_window: 256000 },
    ] });
  });
  const catalog = new LlmCatalog();
  const module = {
    id: "openai-compatible" as const, available: true, enabled: true,
    defaultModel: "preset", models: ["preset"], baseUrl: "http://127.0.0.1:1/v1",
  };
  const [first, concurrent] = await Promise.all([catalog.get(module), catalog.get(module)]);
  assert.equal(first.source, "live");
  assert.equal(concurrent, first);
  assert.equal(await catalog.get(module), first);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(catalog.peek(module.id, "xiaomi/mimo-v2.6-pro", module.baseUrl, true)?.effortLevels, []);
  assert.equal(catalog.peek(module.id, "preset", module.baseUrl, true), undefined);
  fetch.mock.mockImplementation(async () => Response.error());
  const fallback = await catalog.get(module, undefined, true);
  assert.equal(fallback.source, "preset");
  assert.deepEqual(fallback.models.map((model) => model.id), ["preset"]);
});
