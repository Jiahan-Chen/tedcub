import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HarnessAuthManager } from "./manager.js";
import { DEFAULT_WORKSPACE_GOVERNANCE, normalizeWorkspaceGovernance } from "./policy.js";
import type { WorkspaceGovernanceConfig } from "./types.js";

const mimo = { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" };

test("new and legacy policies default to MiMo, with invalid fields falling back", () => {
  assert.deepEqual(DEFAULT_WORKSPACE_GOVERNANCE.createdEmployeeDefaultLlm, mimo);
  assert.deepEqual(normalizeWorkspaceGovernance({ dispatchDailyBudget: 12 }).createdEmployeeDefaultLlm, mimo);
  for (const invalid of [[], true, { mode: " ", model: "m" }, { mode: "demo", model: " " }, { ...mimo, effort: 1 }]) {
    const input = { createdEmployeeDefaultLlm: invalid } as Partial<WorkspaceGovernanceConfig>;
    assert.deepEqual(normalizeWorkspaceGovernance(input).createdEmployeeDefaultLlm, mimo);
    const fallback = normalizeWorkspaceGovernance({ createdEmployeeDefaultLlm: null });
    assert.equal(normalizeWorkspaceGovernance(input, fallback).createdEmployeeDefaultLlm, null);
  }
});

test("normalizes whitespace and retains explicit follow-global across saves, presets and reloads", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-policy-llm-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const manager = new HarnessAuthManager({ dataDir });
  const legacy = manager.getPolicy();
  delete legacy.governance!.createdEmployeeDefaultLlm;
  fs.writeFileSync(path.join(dataDir, "permissions.json"), JSON.stringify(legacy));

  const reloaded = new HarnessAuthManager({ dataDir });
  assert.deepEqual(reloaded.getPolicy().governance?.createdEmployeeDefaultLlm, mimo);
  const save = (governance: Partial<WorkspaceGovernanceConfig>) => reloaded.updatePolicy({ governance }, { requirePersistence: true });
  save({ createdEmployeeDefaultLlm: { mode: " demo ", model: " alternate ", effort: " high " } });
  assert.deepEqual(new HarnessAuthManager({ dataDir }).getPolicy().governance?.createdEmployeeDefaultLlm,
    { mode: "demo", model: "alternate", effort: "high" });
  assert.deepEqual(save({ createdEmployeeDefaultLlm: { ...mimo, effort: "  " } }).governance?.createdEmployeeDefaultLlm, mimo);
  save({ createdEmployeeDefaultLlm: null });
  save({ dispatchDailyBudget: 12 });
  reloaded.applyPreset("workspace");
  assert.equal(new HarnessAuthManager({ dataDir }).getPolicy().governance?.createdEmployeeDefaultLlm, null);
});

test("a failed required save leaves the previous policy active", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-policy-llm-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const manager = new HarnessAuthManager({ dataDir });
  const before = manager.getPolicy();
  fs.renameSync(path.join(dataDir, "permissions.json"), path.join(dataDir, "original.json"));
  fs.mkdirSync(path.join(dataDir, "permissions.json"));
  assert.throws(() => manager.updatePolicy({ governance: { createdEmployeeDefaultLlm: null } }, { requirePersistence: true }), /save.*policy/i);
  assert.deepEqual(manager.getPolicy(), before);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ["original.json", "permissions.json"]);
});
