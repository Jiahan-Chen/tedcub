import assert from "node:assert/strict";
import test from "node:test";
import { api, type GovernanceWorkspaceConfig } from "../api";
import { parseLlmCatalog } from "./llm-effort";
import {
  buildDefaultLlmSelectState,
  decodeDefaultLlmValue,
  DEFAULT_CREATED_EMPLOYEE_LLM,
  DEFAULT_GOVERNANCE_CONFIG,
  encodeDefaultLlmValue,
  FOLLOW_GLOBAL_SELECT_VALUE,
  formatGovernanceErrorMessage,
  mergeGovernanceState,
  normalizeCreatedEmployeeDefaultLlm,
  submitGovernancePatch,
} from "./governance-default-llm";

test("DEFAULT_CREATED_EMPLOYEE_LLM locks to openai-compatible / xiaomi/mimo-v2.6-pro", () => {
  assert.deepEqual(DEFAULT_CREATED_EMPLOYEE_LLM, {
    mode: "openai-compatible",
    model: "xiaomi/mimo-v2.6-pro",
  });
  assert.deepEqual(DEFAULT_GOVERNANCE_CONFIG.createdEmployeeDefaultLlm, DEFAULT_CREATED_EMPLOYEE_LLM);
});

test("normalizeCreatedEmployeeDefaultLlm handles default, explicit null, valid object, effort, and junk", () => {
  assert.deepEqual(normalizeCreatedEmployeeDefaultLlm(undefined), DEFAULT_CREATED_EMPLOYEE_LLM);
  assert.equal(normalizeCreatedEmployeeDefaultLlm(null), null);
  assert.deepEqual(
    normalizeCreatedEmployeeDefaultLlm({ mode: " codex-cli ", model: " gpt-5.5 ", effort: " high " }),
    { mode: "codex-cli", model: "gpt-5.5", effort: "high" },
  );
  assert.deepEqual(
    normalizeCreatedEmployeeDefaultLlm({ mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro", effort: "   " }),
    { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" },
  );
  // Invalid payloads safely fall back to fallback without throwing
  assert.deepEqual(normalizeCreatedEmployeeDefaultLlm({ mode: "", model: "x" }), DEFAULT_CREATED_EMPLOYEE_LLM);
  assert.deepEqual(normalizeCreatedEmployeeDefaultLlm({ mode: "openai-compatible", model: "  " }), DEFAULT_CREATED_EMPLOYEE_LLM);
  assert.deepEqual(normalizeCreatedEmployeeDefaultLlm(["openai-compatible", "x"]), DEFAULT_CREATED_EMPLOYEE_LLM);
  assert.equal(normalizeCreatedEmployeeDefaultLlm("bad-string", null), null);
});

test("mergeGovernanceState preserves explicit null and falls back on missing legacy field", () => {
  const legacyMerged = mergeGovernanceState({
    dispatchDailyBudget: 50,
    defaultManagerMode: "ask",
    createdEmployeeDefaultPreset: "workspace",
  });
  assert.deepEqual(legacyMerged.createdEmployeeDefaultLlm, DEFAULT_CREATED_EMPLOYEE_LLM);
  assert.equal(legacyMerged.dispatchDailyBudget, 50);

  const followGlobal = mergeGovernanceState({
    dispatchDailyBudget: 30,
    defaultManagerMode: "allow",
    createdEmployeeDefaultPreset: "inherit",
    createdEmployeeDefaultLlm: null,
  });
  assert.equal(followGlobal.createdEmployeeDefaultLlm, null);

  // Subsequent partial patch on another field must keep null instead of falling back to MiMo
  const afterBudgetPatch = mergeGovernanceState({ dispatchDailyBudget: 10 }, followGlobal);
  assert.equal(afterBudgetPatch.dispatchDailyBudget, 10);
  assert.equal(afterBudgetPatch.createdEmployeeDefaultLlm, null);
});

test("encodeDefaultLlmValue and decodeDefaultLlmValue distinguish cross-module identical model ids and special chars", () => {
  assert.equal(encodeDefaultLlmValue(null), FOLLOW_GLOBAL_SELECT_VALUE);
  assert.equal(decodeDefaultLlmValue(FOLLOW_GLOBAL_SELECT_VALUE), null);

  const v1 = encodeDefaultLlmValue({ mode: "openai-compatible", model: "deepseek/deepseek-chat" });
  const v2 = encodeDefaultLlmValue({ mode: "zengate", model: "deepseek/deepseek-chat" });
  const v3 = encodeDefaultLlmValue({ mode: "ollama", model: "qwen3:32b" });

  assert.notEqual(v1, v2);
  assert.deepEqual(decodeDefaultLlmValue(v1), { mode: "openai-compatible", model: "deepseek/deepseek-chat" });
  assert.deepEqual(decodeDefaultLlmValue(v2), { mode: "zengate", model: "deepseek/deepseek-chat" });
  assert.deepEqual(decodeDefaultLlmValue(v3), { mode: "ollama", model: "qwen3:32b" });
  assert.equal(decodeDefaultLlmValue("not-json"), null);
});

test("buildDefaultLlmSelectState matches catalog models by mode+model and keeps cross-module models distinct", () => {
  const catalog = parseLlmCatalog({
    modules: [
      {
        mode: "openai-compatible",
        source: "live",
        models: [
          { id: "xiaomi/mimo-v2.6-pro", displayName: "MiMo v2.6 Pro" },
          { id: "deepseek-chat", displayName: "DeepSeek Chat" },
        ],
      },
      {
        mode: "zengate",
        source: "live",
        models: [
          { id: "deepseek-chat", displayName: "DeepSeek Chat" },
        ],
      },
    ],
  });

  const state = buildDefaultLlmSelectState({
    current: DEFAULT_CREATED_EMPLOYEE_LLM,
    catalog,
    loading: false,
    error: null,
    isZh: true,
  });

  assert.equal(state.selectedValue, encodeDefaultLlmValue(DEFAULT_CREATED_EMPLOYEE_LLM));
  assert.equal(state.unavailableSavedOption, null);
  assert.equal(state.isCurrentUnavailable, false);
  assert.equal(state.isEmptyCatalog, false);
  assert.equal(state.groups.length, 2);
  assert.equal(state.groups[0].options[0].label, "openai-compatible / xiaomi/mimo-v2.6-pro (MiMo v2.6 Pro)");

  const optA = state.groups[0].options[1];
  const optB = state.groups[1].options[0];
  assert.notEqual(optA.value, optB.value);
  assert.notEqual(optA.label, optB.label);
});

test("buildDefaultLlmSelectState preserves saved model outside catalog and marks it unavailable", () => {
  const catalog = parseLlmCatalog({
    modules: [
      {
        mode: "codex-cli",
        source: "live",
        models: [{ id: "gpt-5.5", displayName: "gpt-5.5" }],
      },
    ],
  });

  const zhState = buildDefaultLlmSelectState({
    current: DEFAULT_CREATED_EMPLOYEE_LLM,
    catalog,
    loading: false,
    error: null,
    isZh: true,
  });
  assert.equal(zhState.isCurrentUnavailable, true);
  assert.equal(zhState.unavailableSavedOption?.value, encodeDefaultLlmValue(DEFAULT_CREATED_EMPLOYEE_LLM));
  assert.equal(
    zhState.unavailableSavedOption?.label,
    "openai-compatible / xiaomi/mimo-v2.6-pro（当前不可用）",
  );

  const enState = buildDefaultLlmSelectState({
    current: DEFAULT_CREATED_EMPLOYEE_LLM,
    catalog,
    loading: false,
    error: null,
    isZh: false,
  });
  assert.equal(
    enState.unavailableSavedOption?.label,
    "openai-compatible / xiaomi/mimo-v2.6-pro (Currently unavailable)",
  );
});

test("buildDefaultLlmSelectState handles null (follow global), loading, catalog error, and empty catalog without mutating saved value", () => {
  const nullState = buildDefaultLlmSelectState({
    current: null,
    catalog: parseLlmCatalog({ modules: [] }),
    loading: false,
    error: null,
    isZh: true,
  });
  assert.equal(nullState.selectedValue, FOLLOW_GLOBAL_SELECT_VALUE);
  assert.equal(nullState.unavailableSavedOption, null);
  assert.equal(nullState.isCurrentUnavailable, false);
  assert.equal(nullState.isEmptyCatalog, true);

  const loadingState = buildDefaultLlmSelectState({
    current: DEFAULT_CREATED_EMPLOYEE_LLM,
    catalog: null,
    loading: true,
    error: null,
    isZh: true,
  });
  assert.equal(loadingState.selectedValue, encodeDefaultLlmValue(DEFAULT_CREATED_EMPLOYEE_LLM));
  assert.equal(loadingState.unavailableSavedOption?.label, "openai-compatible / xiaomi/mimo-v2.6-pro");
  assert.equal(loadingState.isCurrentUnavailable, false);

  const errorState = buildDefaultLlmSelectState({
    current: { mode: "codex-cli", model: "gpt-5.5" },
    catalog: null,
    loading: false,
    error: "HTTP 500",
    isZh: true,
  });
  assert.equal(errorState.selectedValue, encodeDefaultLlmValue({ mode: "codex-cli", model: "gpt-5.5" }));
  assert.equal(errorState.unavailableSavedOption?.value, encodeDefaultLlmValue({ mode: "codex-cli", model: "gpt-5.5" }));
  assert.equal(errorState.isEmptyCatalog, false);
});

test("formatGovernanceErrorMessage strips stack traces and falls back cleanly", () => {
  assert.equal(
    formatGovernanceErrorMessage(new Error("PUT failed: disk full\n    at savePolicy"), "默认错误", "Default err", true),
    "PUT failed: disk full",
  );
  assert.equal(
    formatGovernanceErrorMessage(new Error("   at foo.ts:1:1"), "保存失败", "Save failed", true),
    "保存失败",
  );
  assert.equal(
    formatGovernanceErrorMessage(null, "保存失败", "Save failed", false),
    "Save failed",
  );
});

test("submitGovernancePatch sends partial patch only, echoes server response, supports null, and preserves old value on PUT failure", async () => {
  const originalFetch = globalThis.fetch;
  let serverGovernance: GovernanceWorkspaceConfig = {
    dispatchDailyBudget: 45,
    defaultManagerMode: "ask",
    createdEmployeeDefaultPreset: "workspace",
    createdEmployeeDefaultLlm: { ...DEFAULT_CREATED_EMPLOYEE_LLM },
    fixedRoutes: [{ fromRoomId: "*:user", toRoomId: "mgr_1" }],
  };
  const sentBodies: Array<Record<string, unknown>> = [];
  let failNextPut = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/auth/policy") && method === "GET") {
      return new Response(
        JSON.stringify({
          policy: {
            version: 1,
            preset: "workspace",
            sandboxMode: "workspace-write",
            approvalPolicy: "on-request",
            allowedDirectories: [],
            capabilities: {},
            commandRules: [],
            deniedPaths: [],
            governance: serverGovernance,
            updatedAt: "2026-12-18T12:00:00.000Z",
          },
          managers: [],
          pending: [],
          audit: [],
          platform: "linux",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/auth/policy") && method === "PUT") {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      sentBodies.push(body);
      if (failNextPut) {
        return new Response(JSON.stringify({ error: "Persisting policy failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      const patchGov = (body.governance || {}) as Partial<GovernanceWorkspaceConfig>;
      serverGovernance = mergeGovernanceState(patchGov, serverGovernance);
      return new Response(
        JSON.stringify({
          policy: {
            version: 1,
            preset: "workspace",
            sandboxMode: "workspace-write",
            approvalPolicy: "on-request",
            allowedDirectories: [],
            capabilities: {},
            commandRules: [],
            deniedPaths: [],
            governance: serverGovernance,
            updatedAt: "2026-12-18T12:01:00.000Z",
          },
          managers: [],
          pending: [],
          audit: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Initial load sees default MiMo and server's other governance settings
    const initial = await api.getAuthPolicy();
    let localGov = mergeGovernanceState(initial.policy.governance, DEFAULT_GOVERNANCE_CONFIG);
    assert.deepEqual(localGov.createdEmployeeDefaultLlm, DEFAULT_CREATED_EMPLOYEE_LLM);

    // 2. Switch to another model: MUST send only { governance: { createdEmployeeDefaultLlm } }
    const pickRes = await submitGovernancePatch({
      currentGovernance: localGov,
      patch: { createdEmployeeDefaultLlm: { mode: "codex-cli", model: "gpt-5.5" } },
      updatePolicy: api.updateAuthPolicy,
      isZh: true,
    });
    assert.equal(pickRes.ok, true);
    assert.deepEqual(sentBodies[0], {
      governance: { createdEmployeeDefaultLlm: { mode: "codex-cli", model: "gpt-5.5" } },
    });
    localGov = pickRes.governance;
    assert.deepEqual(localGov.createdEmployeeDefaultLlm, { mode: "codex-cli", model: "gpt-5.5" });
    assert.equal(localGov.dispatchDailyBudget, 45);
    assert.equal(localGov.fixedRoutes?.length, 1);

    // 3. Simulated refresh echoes persisted model
    const afterRefresh1 = await api.getAuthPolicy();
    localGov = mergeGovernanceState(afterRefresh1.policy.governance, DEFAULT_GOVERNANCE_CONFIG);
    assert.deepEqual(localGov.createdEmployeeDefaultLlm, { mode: "codex-cli", model: "gpt-5.5" });

    // 4. PUT failure preserves previous selection and surfaces server error
    failNextPut = true;
    const failedRes = await submitGovernancePatch({
      currentGovernance: localGov,
      patch: { createdEmployeeDefaultLlm: null },
      updatePolicy: api.updateAuthPolicy,
      isZh: true,
    });
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.error, "Persisting policy failed");
    assert.deepEqual(failedRes.governance.createdEmployeeDefaultLlm, { mode: "codex-cli", model: "gpt-5.5" });
    assert.deepEqual(serverGovernance.createdEmployeeDefaultLlm, { mode: "codex-cli", model: "gpt-5.5" });

    // 5. Retry setting Follow Global (null) succeeds and survives refresh
    failNextPut = false;
    const nullRes = await submitGovernancePatch({
      currentGovernance: localGov,
      patch: { createdEmployeeDefaultLlm: null },
      updatePolicy: api.updateAuthPolicy,
      isZh: true,
    });
    assert.equal(nullRes.ok, true);
    assert.deepEqual(sentBodies[2], { governance: { createdEmployeeDefaultLlm: null } });
    assert.equal(nullRes.governance.createdEmployeeDefaultLlm, null);

    const afterRefresh2 = await api.getAuthPolicy();
    localGov = mergeGovernanceState(afterRefresh2.policy.governance, DEFAULT_GOVERNANCE_CONFIG);
    assert.equal(localGov.createdEmployeeDefaultLlm, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
