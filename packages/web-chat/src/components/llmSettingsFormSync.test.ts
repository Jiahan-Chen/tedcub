import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import type { HealthInfo } from "../api";
import {
  extractLlmSettingsFormSnapshot,
  shouldSeedLlmSettingsForm,
} from "./llmSettingsFormSync";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROTOTYPE_DIR = path.resolve(__dirname, "../../../..");

function extractWindowsBridgeScript(programCs: string): string {
  const startMarker = "private string BuildBridgeInjectionScript()";
  const startIdx = programCs.indexOf(startMarker);
  assert.ok(startIdx >= 0, "BuildBridgeInjectionScript() not found in Program.cs");
  const endIdx = programCs.indexOf("return sb.ToString();", startIdx);
  assert.ok(endIdx > startIdx, "End of BuildBridgeInjectionScript() not found");
  const body = programCs.slice(startIdx, endIdx);

  const lines: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const match = rawLine.match(/sb\.AppendLine\((.*)\);$/);
    if (!match) continue;
    let expr = match[1].trim();
    expr = expr.replace(/" \+ appearance \+ "/g, "light");
    assert.ok(expr.startsWith('"') && expr.endsWith('"'), `Unexpected AppendLine expression: ${expr}`);
    const unescaped = expr.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    lines.push(unescaped);
  }
  return lines.join("\n");
}

function extractMacOsBridgeScript(mainSwift: string): string {
  const match = mainSwift.match(/let bridgeScript = """\r?\n([\s\S]*?)\r?\n\s*"""/);
  assert.ok(match, "bridgeScript not found in macOS main.swift");
  return match[1].replace(/\\\(initialSystemAppearance\)/g, "dark");
}

function makeFakeWindowEnv(platform: "windows" | "macos") {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const postedMessages: unknown[] = [];
  const doc: { documentElement: { dataset: Record<string, string> } | null } = {
    documentElement: null,
  };

  const sandbox: Record<string, unknown> = {
    document: doc,
    CustomEvent: class CustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const arr = listeners.get(type) || [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    dispatchEvent() {
      return true;
    },
  };

  if (platform === "windows") {
    sandbox.chrome = {
      webview: {
        postMessage(msg: unknown) {
          postedMessages.push(msg);
        },
        postMessageWithAdditionalObjects(msg: unknown) {
          postedMessages.push(msg);
        },
      },
    };
  } else {
    sandbox.webkit = {
      messageHandlers: {
        tedcubBridge: {
          postMessage(msg: unknown) {
            postedMessages.push(msg);
          },
        },
      },
    };
  }

  sandbox.window = sandbox;
  return { sandbox, doc, listeners, postedMessages };
}

test("Windows Program.cs awaits bridge preload and registers NavigationCompleted fallback", () => {
  const programCs = fs.readFileSync(
    path.join(PROTOTYPE_DIR, "shells/windows/Program.cs"),
    "utf8",
  );
  assert.match(programCs, /await\s+ConfigureWebView2Async\(\);/);
  assert.match(programCs, /private\s+async\s+Task\s+ConfigureWebView2Async\(\)/);
  assert.match(programCs, /await\s+core\.AddScriptToExecuteOnDocumentCreatedAsync\(BuildBridgeInjectionScript\(\)\);/);
  assert.match(programCs, /core\.NavigationCompleted\s*\+=\s*OnNavigationCompleted;/);
  assert.match(programCs, /bridge-error/);
});

test("Windows bridge injection succeeds when document.documentElement is null at document_start", async () => {
  const programCs = fs.readFileSync(
    path.join(PROTOTYPE_DIR, "shells/windows/Program.cs"),
    "utf8",
  );
  const script = extractWindowsBridgeScript(programCs);
  const { sandbox, doc, listeners, postedMessages } = makeFakeWindowEnv("windows");

  vm.runInNewContext(script, sandbox);

  const shell = sandbox.TedcubNativeShell as Record<string, (...args: unknown[]) => Promise<unknown>>;
  assert.equal(typeof shell, "object", "window.TedcubNativeShell must be attached even when documentElement is null");
  assert.equal(typeof shell.pickDirectory, "function");
  assert.equal(postedMessages.length, 0, "No bridge-error should be posted");

  // Simulate pickDirectory round-trip
  const pickPromise = shell.pickDirectory("Select workspace");
  assert.equal(postedMessages.length, 1);
  const req = postedMessages[0] as { id: number; method: string; args: { prompt: string } };
  assert.equal(req.method, "pickDirectory");
  assert.equal(req.args.prompt, "Select workspace");
  const resolveFn = sandbox.__tedcubBridgeResolve as (id: number, ok: boolean, payload: unknown) => void;
  resolveFn(req.id, true, "C:\\Users\\demo\\workspace");
  assert.equal(await pickPromise, "C:\\Users\\demo\\workspace");

  // Simulate DOM becoming available on DOMContentLoaded
  doc.documentElement = { dataset: {} };
  for (const fn of listeners.get("DOMContentLoaded") || []) {
    fn({});
  }
  assert.equal(doc.documentElement.dataset.tedcubShell, "windows");
  assert.equal(doc.documentElement.dataset.tedcubSystemAppearance, "light");

  // Re-running script (NavigationCompleted fallback) must be idempotent
  const dragoverCountBefore = (listeners.get("dragover") || []).length;
  vm.runInNewContext(script, sandbox);
  assert.equal((listeners.get("dragover") || []).length, dragoverCountBefore);
});

test("macOS bridge injection succeeds when document.documentElement is null at document_start", async () => {
  const mainSwift = fs.readFileSync(
    path.join(PROTOTYPE_DIR, "shells/macos/Sources/main.swift"),
    "utf8",
  );
  const script = extractMacOsBridgeScript(mainSwift);
  const { sandbox, doc, listeners, postedMessages } = makeFakeWindowEnv("macos");

  vm.runInNewContext(script, sandbox);

  const shell = sandbox.TedcubNativeShell as Record<string, (...args: unknown[]) => Promise<unknown>>;
  assert.equal(typeof shell, "object", "macOS window.TedcubNativeShell must attach when documentElement is null");
  const pickPromise = shell.pickDirectory("Choose folder");
  assert.equal(postedMessages.length, 1);
  const req = postedMessages[0] as { id: number; method: string; args: { prompt: string } };
  assert.equal(req.method, "pickDirectory");
  const resolveFn = sandbox.__tedcubBridgeResolve as (id: number, ok: boolean, payload: unknown) => void;
  resolveFn(req.id, true, "/tmp/example-workspace");
  assert.equal(await pickPromise, "/tmp/example-workspace");

  doc.documentElement = { dataset: {} };
  for (const fn of listeners.get("DOMContentLoaded") || []) {
    fn({});
  }
  assert.equal(doc.documentElement.dataset.tedcubShell, "macos");
  assert.equal(doc.documentElement.dataset.tedcubVibrancy, "macos");
  assert.equal(doc.documentElement.dataset.tedcubSystemAppearance, "dark");
});

test("LlmSettingsDialog form sync seeds once per open and ignores window-focus health refreshes", () => {
  // 1. Dialog opens with health already present -> seeds once
  const first = shouldSeedLlmSettingsForm(true, true, false);
  assert.deepEqual(first, { shouldSeed: true, nextSeeded: true });

  // 2. Native folder picker closes -> window refocus triggers /api/health refresh -> must NOT re-seed
  const afterFocusRefresh = shouldSeedLlmSettingsForm(true, true, first.nextSeeded);
  assert.deepEqual(afterFocusRefresh, { shouldSeed: false, nextSeeded: true });

  // 3. Embedded panel opens before health arrives -> waits until health arrives, then seeds once
  const waitingForHealth = shouldSeedLlmSettingsForm(true, false, false);
  assert.deepEqual(waitingForHealth, { shouldSeed: false, nextSeeded: false });
  const healthArrived = shouldSeedLlmSettingsForm(true, true, waitingForHealth.nextSeeded);
  assert.deepEqual(healthArrived, { shouldSeed: true, nextSeeded: true });
  const subsequentRefresh = shouldSeedLlmSettingsForm(true, true, healthArrived.nextSeeded);
  assert.deepEqual(subsequentRefresh, { shouldSeed: false, nextSeeded: true });

  // 4. Closing dialog resets seed flag so reopening picks up latest persisted health
  const closed = shouldSeedLlmSettingsForm(false, true, subsequentRefresh.nextSeeded);
  assert.deepEqual(closed, { shouldSeed: false, nextSeeded: false });
  const reopened = shouldSeedLlmSettingsForm(true, true, closed.nextSeeded);
  assert.deepEqual(reopened, { shouldSeed: true, nextSeeded: true });
});

test("extractLlmSettingsFormSnapshot maps kernelConfig directories and custom API fields", () => {
  const fakeHealth = {
    llm: { mode: "openai-compatible", baseUrl: "https://api.example.com/v1", model: "gpt-4.1-mini" },
    modules: [
      {
        id: "openai-compatible",
        baseUrl: "https://custom.example.com/v1",
        models: ["model-a", "model-b"],
      },
    ],
    kernelConfig: {
      rolloverSoftTokenLimit: 90000,
      autoRolloverBaton: false,
      rolloverCarryoverTurns: 4,
      sopHubDir: "C:\\Users\\demo\\sop-hub",
      workspaceRootDir: "C:\\Users\\demo\\projects",
    },
  } as unknown as HealthInfo;

  const snap = extractLlmSettingsFormSnapshot(fakeHealth);
  assert.equal(snap.customBaseUrl, "https://custom.example.com/v1");
  assert.equal(snap.customApiKey, "");
  assert.equal(snap.customModelsText, "model-a, model-b");
  assert.equal(snap.softTokenLimit, 90000);
  assert.equal(snap.autoRolloverBaton, false);
  assert.equal(snap.carryoverTurns, 4);
  assert.equal(snap.sopHubDir, "C:\\Users\\demo\\sop-hub");
  assert.equal(snap.workspaceRootDir, "C:\\Users\\demo\\projects");
});
