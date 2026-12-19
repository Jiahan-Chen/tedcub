import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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

test("Antigravity catalog keeps official names and uses the shared effort levels", () => {
  const [helium, deepseek, named, neon, carbon, ultra] = normalizeAgyModels([
    { id: "gemini-helium-high", displayName: "Gemini Helium (High)" },
    { id: "gemini-helium-xhigh", displayName: "Gemini Helium (XHigh)" },
    { id: "gemini-helium-low", displayName: "Gemini Helium (Low)" },
    { id: "gemini-helium-medium", displayName: "Gemini Helium (Medium)" },
    { id: "deepseek-r2-high", displayName: "DeepSeek R2 (High)" },
    { id: "my-new-codename-medium", displayName: "Codename X (High)" },
    { id: "gemini-pro-orchestrator-neon", displayName: "Orchestrator (Neon)" },
    { id: "external-carbon", displayName: "Orchestrator (Carbon)" },
    { id: "extended-model-ultra", displayName: "Extended (ULTRA)" },
  ]);
  assert.equal(helium.displayName, "Gemini Helium");
  assert.deepEqual(helium.effortLevels, ["low", "medium", "high", "xhigh"]);
  assert.equal(helium.rawModelId, "gemini-helium-medium");
  assert.equal(deepseek.displayName, "DeepSeek R2");
  assert.equal(deepseek.providerGroup, "agy-3p");
  assert.equal(named.displayName, "Codename X (High)");
  assert.equal(neon.displayName, "Orchestrator (Neon)");
  assert.equal(carbon.displayName, "Orchestrator (Carbon)");
  assert.equal(carbon.providerGroup, "agy-gemini");
  assert.equal(ultra.displayName, "Extended");
  assert.deepEqual(ultra.effortLevels, ["ultra"]);
  assert.equal(resolveAgyModel("extended-model", "ultra", []), "extended-model-ultra");
});

test("Antigravity catalog awaits startup discovery and a cached ordinary request cannot swallow refresh", {
  skip: process.platform === "win32",
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "tedcub-catalog-test-"));
  const bin = join(home, "agy");
  const calls = join(home, "calls");
  const output = join(home, "models.tsv");
  const release = join(home, "release");
  const env = { HOME: process.env.HOME, AGY_CLI_BIN: process.env.AGY_CLI_BIN };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.AGY_CLI_BIN = bin;
  writeFileSync(bin, `#!/bin/sh
[ "$1" = models ] || exit 1
printf 'models\\n' >> "$HOME/calls"
while [ ! -f "$HOME/release" ]; do sleep 0.01; done
exec cat "$HOME/models.tsv"
`, { mode: 0o700 });
  const module = {
    id: "gemini-cli" as const, enabled: true, available: true,
    models: ["obsolete-preset"], defaultModel: "gemini-pro-orchestrator-argon",
  };
  const catalog = new LlmCatalog();
  writeFileSync(output, "gemini-helium-high\tGemini Helium (High)\n");
  catalog.prewarmAgy([module]);
  for (let attempt = 0; attempt < 300 && !existsSync(calls); attempt++) await delay(10);
  const launchedBeforeRequest = existsSync(calls);
  let settled = false;
  const initial = catalog.get(module).then((value) => { settled = true; return value; });
  const refreshDuringWarmup = catalog.get(module, undefined, true);
  try {
    assert.ok(launchedBeforeRequest, "warmup must launch the CLI before the first request");
    await delay(20);
    assert.equal(settled, false);
  } finally {
    writeFileSync(release, "");
    await Promise.allSettled([initial, refreshDuringWarmup]);
  }
  const first = await initial;
  assert.equal(await refreshDuringWarmup, first);
  assert.equal(first.source, "live");
  assert.equal(first.stale, false);
  assert.deepEqual(first.models.map(({ id, displayName }) => [id, displayName]), [["gemini-helium", "Gemini Helium"]]);
  assert.equal(readFileSync(calls, "utf8"), "models\n");

  const anotherCatalog = new LlmCatalog();
  writeFileSync(output, "new-vendor-ultra\tNew Vendor (Ultra)\n");
  const ordinary = anotherCatalog.get(module);
  const [old, refreshed, concurrent] = await Promise.all([
    ordinary,
    anotherCatalog.get(module, undefined, true),
    anotherCatalog.get(module, undefined, true),
  ]);
  assert.equal(old.models[0].id, "gemini-helium");
  assert.equal(refreshed, concurrent);
  assert.deepEqual(refreshed.models.map(({ id, displayName }) => [id, displayName]), [["new-vendor", "New Vendor"]]);
  assert.equal(await anotherCatalog.get(module), refreshed);
  assert.equal(readFileSync(calls, "utf8"), "models\nmodels\n");
  const snapshot = JSON.parse(readFileSync(join(home, ".tedcub", "cache", "agy-models-snapshot.json"), "utf8"));
  assert.deepEqual(snapshot.models, [{ id: "new-vendor-ultra", displayName: "New Vendor (Ultra)" }]);

  writeFileSync(output, "");
  const fallback = await anotherCatalog.get(module, undefined, true);
  assert.deepEqual(fallback, { ...refreshed, stale: true });
  assert.equal(anotherCatalog.peek(module.id, module.defaultModel), undefined);
  assert.equal(readFileSync(calls, "utf8"), "models\nmodels\nmodels\n");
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

test("model metadata uses the first valid positive safe integer output limit", () => {
  const invalidLimits = [0, -1, 1.5, "4096", Number.MAX_SAFE_INTEGER + 1, null];
  const models = parseModelMetadata([
    { id: "xiaomi/mimo-v2.6-pro", max_output_tokens: 131072, max_completion_tokens: 8192, context_window: 256000 },
    { id: "completion", max_output_tokens: -1, max_completion_tokens: 4096, maxOutputTokens: 8192 },
    { id: "camel", max_completion_tokens: "4096", maxOutputTokens: 8192 },
    { id: "context-only", context_length: 32000 },
    ...invalidLimits.map((value, index) => ({ id: `invalid-${index}`, max_output_tokens: value })),
  ]);
  assert.deepEqual(models.map((model) => model.maxOutputTokens), [131072, 4096, 8192, undefined, ...invalidLimits.map(() => undefined)]);
  assert.equal(models[0].contextWindow, 256000);
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(models[3])), "maxOutputTokens"), false);
});

test("the gateway catalog shares startup warmup with a refresh and falls back to presets", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.href, "http://127.0.0.1:2/v1/models");
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer fixture");
    assert.equal(options.redirect, "error");
    return Response.json({ data: [
      { id: "xiaomi/mimo-v2.6-pro", reasoning: true, reasoning_levels: [], context_window: 256000, max_output_tokens: 131072 },
    ] });
  });
  const catalog = new LlmCatalog();
  const module = {
    id: "openai-compatible" as const, available: true, enabled: true,
    defaultModel: "preset", models: ["preset"], baseUrl: "http://127.0.0.1:1/v1",
  };
  assert.equal(catalog.prewarmOpenAiCompatible([{ ...module, enabled: false }, { ...module, available: false }]), undefined);
  assert.equal(fetch.mock.callCount(), 0);
  const config = { baseUrl: "http://127.0.0.1:2/v1", apiKey: "fixture" };
  assert.equal(catalog.prewarmOpenAiCompatible([module], config), undefined);
  assert.equal(catalog.peek(module.id, "xiaomi/mimo-v2.6-pro", config.baseUrl), undefined);
  const [first, concurrent] = await Promise.all([catalog.get(module, config, true), catalog.get(module, config)]);
  assert.equal(first.source, "live");
  assert.equal(concurrent, first);
  assert.equal(await catalog.get(module, config), first);
  assert.equal(fetch.mock.callCount(), 1);
  const model = catalog.peek(module.id, "xiaomi/mimo-v2.6-pro", config.baseUrl, true);
  assert.deepEqual(model?.effortLevels, []);
  assert.equal(model?.maxOutputTokens, 131072);
  assert.equal(catalog.peek(module.id, "xiaomi/mimo-v2.6-pro", module.baseUrl), undefined);
  assert.equal(catalog.peek(module.id, "preset", config.baseUrl, true), undefined);
  for (const failedRequest of [
    async () => new Response("invalid JSON"),
    async () => { throw new TypeError("connection refused"); },
    async () => { throw new DOMException("request timed out", "TimeoutError"); },
  ]) {
    fetch.mock.mockImplementation(failedRequest);
    const failedCatalog = new LlmCatalog();
    failedCatalog.prewarmOpenAiCompatible([module], config);
    const fallback = await failedCatalog.get(module, config);
    assert.equal(fallback.source, "preset");
    assert.deepEqual(fallback.models.map((model) => model.id), ["preset"]);
    assert.equal(await failedCatalog.get(module, config), fallback);
  }
});
