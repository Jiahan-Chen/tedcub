import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSubmitModelId,
  deriveFallbackModels,
  findCatalogModel,
  normalizeEffort,
  parseLlmCatalog,
  pickFallbackEffort,
  resolveComposerSelection,
  resolveStoredComposerEffort,
  sortEfforts,
  splitLegacyEffortModel,
} from "./llm-effort";

test("normalizeEffort accepts known + Codex-declared levels and rejects junk", () => {
  assert.equal(normalizeEffort(" High "), "high");
  assert.equal(normalizeEffort("x-high"), "xhigh");
  assert.equal(normalizeEffort("off"), "none");
  assert.equal(normalizeEffort("ultra"), "ultra");
  assert.equal(normalizeEffort("persistent"), "persistent");
  assert.equal(normalizeEffort(""), null);
  assert.equal(normalizeEffort(42), null);
  assert.equal(normalizeEffort("rm -rf /"), null);
});

test("sortEfforts orders by canonical scale, dedupes, keeps unknown last", () => {
  assert.deepEqual(sortEfforts(["max", "low", "none", "High", "low", "zeta", "xhigh"]), [
    "none",
    "low",
    "high",
    "xhigh",
    "max",
    "zeta",
  ]);
});

test("splitLegacyEffortModel strips only agy effort suffixes", () => {
  assert.deepEqual(splitLegacyEffortModel("gemini-4-neon-xhigh"), { base: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(splitLegacyEffortModel("claude-opus-5-5-low"), { base: "claude-opus-5-5", effort: "low" });
  assert.deepEqual(splitLegacyEffortModel("gemini-pro-orchestrator"), {
    base: "gemini-pro-orchestrator",
    effort: null,
  });
  assert.deepEqual(splitLegacyEffortModel("deepseek/deepseek-flash"), {
    base: "deepseek/deepseek-flash",
    effort: null,
  });
});

test("deriveFallbackModels merges agy suffix variants into one base with efforts", () => {
  const models = deriveFallbackModels("gemini-cli", [
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-low",
    "gemini-4-hydrogen-xhigh",
    "gemini-4-hydrogen-medium",
    "gemini-pro-orchestrator",
    "claude-opus-5-5-medium",
  ]);
  assert.deepEqual(
    models.map((m) => m.id),
    ["gemini-4-hydrogen", "gemini-pro-orchestrator", "claude-opus-5-5"],
  );
  const hydrogen = models[0];
  assert.deepEqual(hydrogen.efforts, ["low", "medium", "high", "xhigh"]);
  assert.equal(hydrogen.defaultEffort, "high");
  assert.equal(hydrogen.legacyCombined, true);
  assert.deepEqual(models[1].efforts, [], "plain agy model has no effort control");
  assert.equal(models[2].defaultEffort, "medium", "falls back to highest available when no high");
});

test("deriveFallbackModels gives claude/codex their CLI effort scales and leaves APIs empty", () => {
  assert.deepEqual(deriveFallbackModels("claude-cli", ["opus"])[0].efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(deriveFallbackModels("codex-cli", ["gpt-5.5"])[0].efforts, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(deriveFallbackModels("openai-compatible", ["deepseek/deepseek-flash"])[0].efforts, []);
});

test("legacy combined room value is split for display and mapped back on submit", () => {
  const models = deriveFallbackModels("gemini-cli", ["gemini-4-neon-high", "gemini-4-neon-low"]);
  const sel = resolveComposerSelection(models, "gemini-4-neon-low", undefined);
  assert.equal(sel.displayModel, "gemini-4-neon");
  assert.equal(sel.effort, "low");
  assert.equal(sel.effortFallback, false);
  assert.equal(buildSubmitModelId(sel.entry!, "high"), "gemini-4-neon-high");
  assert.equal(buildSubmitModelId(sel.entry!, "xhigh"), "gemini-4-neon", "unknown combo falls back to base id");
});

test("backend catalog with aliases resolves legacy ids without recombining on submit", () => {
  const catalog = parseLlmCatalog({
    providers: [
      {
        mode: "gemini-cli",
        models: [
          {
            id: "gemini-4-neon",
            reasoning_levels: ["low", "high"],
            default_reasoning_level: "high",
            context_window: "1000000",
            aliases: ["gemini-4-neon-low", "gemini-4-neon-high"],
          },
        ],
      },
    ],
  });
  const models = catalog.providers[0].models;
  const found = findCatalogModel(models, "gemini-4-neon-low");
  assert.equal(found.entry?.id, "gemini-4-neon");
  assert.equal(found.legacyEffort, "low");
  assert.equal(models[0].contextWindow, 1_000_000);
  assert.equal(buildSubmitModelId(models[0], "low"), "gemini-4-neon");
});

test("parseLlmCatalog tolerates junk, string models, `modes` map and object effort lists", () => {
  assert.deepEqual(parseLlmCatalog(null).providers, []);
  assert.deepEqual(parseLlmCatalog({ providers: "x" }).providers, []);
  const cat = parseLlmCatalog({
    modes: {
      "openai-compatible": [
        "xiaomi/mimo-v2.6-flash",
        { id: "deepseek/deepseek-flash", supported_reasoning_levels: [{ effort: "none" }, { effort: "max" }, { effort: "high" }] },
        { id: "" },
        7,
      ],
    },
  });
  const models = cat.providers[0].models;
  assert.equal(models.length, 2);
  assert.deepEqual(models[0].efforts, []);
  assert.deepEqual(models[1].efforts, ["none", "high", "max"]);
  assert.equal(models[1].defaultEffort, null);
});

test("pickFallbackEffort keeps valid, falls back to default, then first, null when none", () => {
  const entry = {
    id: "m",
    label: "m",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    contextWindow: null,
    aliases: [],
    legacyCombined: false,
  };
  assert.equal(pickFallbackEffort(entry, "high"), "high");
  assert.equal(pickFallbackEffort(entry, "max"), "medium");
  assert.equal(pickFallbackEffort({ ...entry, defaultEffort: null }, "max"), "low");
  assert.equal(pickFallbackEffort({ ...entry, efforts: [] }, "high"), null);
  assert.equal(pickFallbackEffort(null, "high"), null);
});

test("resolveComposerSelection flags invalid stored effort as fallback", () => {
  const models = deriveFallbackModels("codex-cli", ["gpt-5.5"]);
  const sel = resolveComposerSelection(models, "gpt-5.5", "max");
  assert.equal(sel.effort, "low");
  assert.equal(sel.effortFallback, true);
  const unknown = resolveComposerSelection(models, "custom-model", "high");
  assert.equal(unknown.entry, null);
  assert.equal(unknown.effort, null);
  assert.equal(unknown.displayModel, "custom-model");
});

test("parseLlmCatalog parses real backend GET /api/llm/catalog modules/effortLevels/effortModelMap contract", () => {
  const backendPayload = {
    modules: [
      {
        mode: "openai-compatible",
        defaultModel: "deepseek/deepseek-flash",
        source: "live",
        models: [
          {
            id: "deepseek/deepseek-flash",
            displayName: "DeepSeek Flash",
            supportsReasoning: true,
            effortLevels: ["none", "low", "high", "max"],
            defaultEffort: "none",
            contextWindow: 131072,
            providerGroup: "deepseek",
          },
          {
            id: "xiaomi/mimo-v2.6-pro",
            displayName: "MiMo v2.6 Pro",
            supportsReasoning: true,
            effortLevels: [],
            contextWindow: 256000,
          },
        ],
      },
      {
        mode: "codex-cli",
        defaultModel: "gpt-6.3-astra",
        source: "live",
        models: [
          {
            id: "gpt-6.3-astra",
            displayName: "GPT-6.3 Astra",
            supportsReasoning: true,
            effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
            defaultEffort: "ultra",
            contextWindow: 272000,
          },
        ],
      },
      {
        mode: "gemini-cli",
        defaultModel: "gemini-4-neon",
        source: "live",
        models: [
          {
            id: "gemini-4-neon",
            displayName: "gemini-4-neon",
            rawModelId: "gemini-4-neon-medium",
            supportsReasoning: true,
            effortLevels: ["low", "medium", "high", "xhigh"],
            defaultEffort: "medium",
            effortModelMap: {
              low: "gemini-4-neon-low",
              medium: "gemini-4-neon-medium",
              high: "gemini-4-neon-high",
              xhigh: "gemini-4-neon-xhigh",
            },
          },
          {
            id: "gemini-pro-orchestrator",
            displayName: "gemini-pro-orchestrator",
            supportsReasoning: false,
            effortLevels: [],
          },
        ],
      },
    ],
  };

  const catalog = parseLlmCatalog(backendPayload);
  assert.equal(catalog.providers.length, 3);

  const magpie = catalog.providers.find((p) => p.mode === "openai-compatible")!;
  assert.equal(magpie.source, "live");
  const deepseek = magpie.models.find((m) => m.id === "deepseek/deepseek-flash")!;
  assert.equal(deepseek.label, "DeepSeek Flash");
  assert.deepEqual(deepseek.efforts, ["none", "low", "high", "max"]);
  assert.equal(deepseek.defaultEffort, "none");
  assert.equal(deepseek.contextWindow, 131072);

  const mimoPro = magpie.models.find((m) => m.id === "xiaomi/mimo-v2.6-pro")!;
  assert.deepEqual(mimoPro.efforts, []);
  assert.equal(mimoPro.defaultEffort, null);

  const codex = catalog.providers.find((p) => p.mode === "codex-cli")!;
  assert.deepEqual(codex.models[0].efforts, ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  assert.equal(codex.models[0].defaultEffort, "ultra");

  const agy = catalog.providers.find((p) => p.mode === "gemini-cli")!;
  const legacySel = resolveComposerSelection(agy.models, "gemini-4-neon-xhigh", undefined);
  assert.equal(legacySel.displayModel, "gemini-4-neon");
  assert.equal(legacySel.effort, "xhigh");
  assert.equal(legacySel.effortFallback, false);
  assert.equal(buildSubmitModelId(legacySel.entry!, "xhigh"), "gemini-4-neon");
});

test("resolveStoredComposerEffort aligns legacy room fallback with backend matchesGlobal rules", () => {
  const catalog = parseLlmCatalog({
    modules: [
      {
        mode: "openai-compatible",
        models: [
          {
            id: "deepseek/deepseek-flash",
            effortLevels: ["none", "low", "high", "max"],
            defaultEffort: "none",
          },
          {
            id: "deepseek/deepseek-chat",
            effortLevels: ["none", "low", "high", "max"],
            defaultEffort: "none",
          },
        ],
      },
    ],
  });
  const models = catalog.providers[0].models;
  const globalLlm = {
    mode: "openai-compatible",
    model: "deepseek/deepseek-flash",
    effort: "max",
  };

  // Legacy room: same mode & model as global, missing effort -> inherits global max
  // so the UI reflects the actual backend effort and clicking `none` triggers onPick("none").
  const legacySameModel = resolveStoredComposerEffort({
    effectiveMode: "openai-compatible",
    activeModelId: "deepseek/deepseek-flash",
    roomPreferredLlm: { mode: "openai-compatible", model: "deepseek/deepseek-flash" },
    globalLlm,
  });
  assert.equal(legacySameModel, "max");
  const legacySelection = resolveComposerSelection(models, "deepseek/deepseek-flash", legacySameModel);
  assert.equal(legacySelection.effort, "max");
  assert.notEqual(legacySelection.effort, "none");

  // Explicit room effort `none` must NOT be overridden by global `max`.
  const explicitNone = resolveStoredComposerEffort({
    effectiveMode: "openai-compatible",
    activeModelId: "deepseek/deepseek-flash",
    roomPreferredLlm: { mode: "openai-compatible", model: "deepseek/deepseek-flash", effort: "none" },
    globalLlm,
  });
  assert.equal(explicitNone, "none");
  assert.equal(resolveComposerSelection(models, "deepseek/deepseek-flash", explicitNone).effort, "none");

  // Legacy room with a DIFFERENT model must NOT inherit global `max` -> falls back to catalog default `none`.
  const legacyDifferentModel = resolveStoredComposerEffort({
    effectiveMode: "openai-compatible",
    activeModelId: "deepseek/deepseek-chat",
    roomPreferredLlm: { mode: "openai-compatible", model: "deepseek/deepseek-chat" },
    globalLlm,
  });
  assert.equal(legacyDifferentModel, null);
  assert.equal(resolveComposerSelection(models, "deepseek/deepseek-chat", legacyDifferentModel).effort, "none");

  // Legacy AGY combined model suffix takes precedence over global effort when room effort is missing.
  const legacyAgy = resolveStoredComposerEffort({
    effectiveMode: "gemini-cli",
    activeModelId: "gemini-4-neon-low",
    roomPreferredLlm: { mode: "gemini-cli", model: "gemini-4-neon-low" },
    globalLlm: { mode: "gemini-cli", model: "gemini-4-neon-low", effort: "high" },
  });
  assert.equal(legacyAgy, "low");
});

test("parseLlmCatalog preserves official displayName, stale flag, and extended effortModelMap for arbitrary AGY models", () => {
  const catalog = parseLlmCatalog({
    modules: [
      {
        mode: "gemini-cli",
        defaultModel: "gemini-helium",
        source: "live",
        stale: true,
        models: [
          {
            id: "gemini-helium",
            displayName: "Gemini Helium",
            rawModelId: "gemini-helium-medium",
            supportsReasoning: true,
            effortLevels: ["low", "medium", "high", "xhigh"],
            defaultEffort: "medium",
            effortModelMap: {
              low: "gemini-helium-low",
              medium: "gemini-helium-medium",
              high: "gemini-helium-high",
              xhigh: "gemini-helium-xhigh",
            },
            providerGroup: "agy-gemini",
          },
          {
            id: "gemini-pro-orchestrator-neon",
            displayName: "Orchestrator (Neon)",
            rawModelId: "gemini-pro-orchestrator-neon",
            supportsReasoning: false,
            effortLevels: [],
            providerGroup: "agy-gemini",
          },
          {
            id: "deepseek-r2",
            displayName: "DeepSeek R2",
            rawModelId: "deepseek-r2-high",
            supportsReasoning: true,
            effortLevels: ["high"],
            defaultEffort: "high",
            effortModelMap: {
              high: "deepseek-r2-high",
            },
            providerGroup: "agy-3p",
          },
          {
            id: "new-model",
            displayName: "New Model",
            rawModelId: "new-model-ultra",
            supportsReasoning: true,
            effortLevels: ["ultra"],
            defaultEffort: "ultra",
            effortModelMap: {
              ultra: "new-model-ultra",
            },
            providerGroup: "agy-3p",
          },
        ],
      },
    ],
  });

  const agy = catalog.providers.find((p) => p.mode === "gemini-cli")!;
  assert.equal(agy.source, "live");
  assert.equal(agy.stale, true);

  const helium = agy.models.find((m) => m.id === "gemini-helium")!;
  assert.equal(helium.label, "Gemini Helium");
  assert.deepEqual(helium.efforts, ["low", "medium", "high", "xhigh"]);
  assert.equal(helium.effortModelMap?.xhigh, "gemini-helium-xhigh");

  const orchestrator = agy.models.find((m) => m.id === "gemini-pro-orchestrator-neon")!;
  assert.equal(orchestrator.label, "Orchestrator (Neon)");
  assert.deepEqual(orchestrator.efforts, []);

  // Arbitrary vendor / codename + extended effort resolves cleanly via effortModelMap
  const ultraSel = resolveComposerSelection(agy.models, "new-model-ultra", undefined);
  assert.equal(ultraSel.entry?.id, "new-model");
  assert.equal(ultraSel.entry?.label, "New Model");
  assert.equal(ultraSel.effort, "ultra");
  assert.equal(buildSubmitModelId(ultraSel.entry!, "ultra"), "new-model");

  // Historical removed model is NOT matched in live catalog and keeps its raw ID echo
  const historicalSel = resolveComposerSelection(agy.models, "gemini-pro-orchestrator-argon", undefined);
  assert.equal(historicalSel.entry, null);
  assert.equal(historicalSel.displayModel, "gemini-pro-orchestrator-argon");
  assert.equal(historicalSel.effort, null);
});
