import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SopKernel, isHiddenChildSubRoom, WORKFLOW_STAGE_MARKER } from "@chat-sop/sop-kernel";
import type { WorkflowModelCandidate, WorkflowRunState, WorkflowStageId } from "@chat-sop/sop-kernel";
import { buildCliInvocation, createNativeSopTools, executeWorkflowTool, resolveCodexNonExecServerRequest, resolveEffectiveRoomAuth } from "@chat-sop/harness-pi";
import { createPresetPolicy, evaluatePolicy } from "@chat-sop/harness-auth";
import {
  ProviderConcurrencyGate,
  loadOrInitWorkflowProfiles,
  normalizeProfilesFile,
  resolveConcurrencyBucket,
  validateProfileAgainstEnabledModes,
  MAGPIE_DEFAULT_BASE_URL,
} from "./workflow-profiles.js";
import {
  extractReviewJsonFromText,
  validateAndNormalizeReviewOutput,
} from "./workflow-review.js";
import { WorkflowRunStore, parseYaml, serializeYaml } from "./workflow-store.js";
import { WorkflowRunner, type WorkflowRunnerDeps } from "./workflow-runner.js";
import { scanOverlappingWorktreeFiles } from "./workflow-worktree.js";
import { SquadPipelineRunner } from "./squad-runner.js";
import { launchWorkflowLongTask, WorkflowLongTaskSandboxError } from "./workflow-longtask.js";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeKernel(dataDir: string): SopKernel {
  return new SopKernel({
    dataDir,
    rolloverSoftTokenLimit: 200_000,
    rolloverWindowTurns: 8,
  });
}

async function initSandboxGitRepo(rootDir: string): Promise<void> {
  fs.mkdirSync(path.join(rootDir, "backend"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "frontend"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "backend", "math.js"),
    "export function add(a, b) { return a - b; }\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(rootDir, "frontend", "view.js"),
    "export function renderTitle(name) { return `Hello ${name}`; }\n",
    "utf8",
  );
  fs.writeFileSync(path.join(rootDir, "shared.txt"), "initial\n", "utf8");

  await execFileAsync("git", ["init", "-b", "main"], { cwd: rootDir });
  await execFileAsync("git", ["config", "user.name", "Tedcub Test"], { cwd: rootDir });
  await execFileAsync("git", ["config", "user.email", "test@tedcub.local"], { cwd: rootDir });
  await execFileAsync("git", ["add", "."], { cwd: rootDir });
  await execFileAsync("git", ["commit", "-m", "init sandbox repo"], { cwd: rootDir });
}

async function gitStdout(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

test("workflow-review enforces blockingCount & verdict consistency and rejects invalid format", () => {
  // 1. Claims PASS while containing a P1 finding -> must force verdict=CHANGES_REQUESTED & blockingCount=1
  const coerced = validateAndNormalizeReviewOutput({
    verdict: "PASS",
    summary: "Found a bug in backend",
    contractCheck: "Backend add() violates contract",
    requiredChecks: ["node --test"],
    findings: [
      {
        severity: "P1",
        owner: "backend",
        category: "core_blocker",
        location: "backend/math.js:1",
        problem: "add() subtracts instead of adding",
        suggestion: "Change a - b to a + b",
        introducedInRound: true,
      },
    ],
  });
  assert.equal(coerced.ok, true);
  if (coerced.ok) {
    assert.equal(coerced.output.verdict, "CHANGES_REQUESTED");
    assert.equal(coerced.verdictAdjusted, true);
    assert.equal(coerced.blockingCount, 1);
    assert.equal(coerced.output.findings.length, 1);
    assert.equal(coerced.output.findings[0].introducedInRound, true);
  }

  // 2. Only P2 finding with PASS_WITH_NOTES -> blockingCount=0, noteCount=1
  const withNotes = validateAndNormalizeReviewOutput({
    verdict: "PASS_WITH_NOTES",
    summary: "Minor style nit",
    contractCheck: "All contracts satisfied",
    requiredChecks: ["npm run typecheck"],
    findings: [
      {
        severity: "P2",
        owner: "frontend",
        category: "edge_case_nitpick",
        location: "frontend/view.js:1",
        problem: "Consider const",
        suggestion: "Optional cleanup",
      },
    ],
  });
  assert.equal(withNotes.ok, true);
  if (withNotes.ok) {
    assert.equal(withNotes.output.verdict, "PASS_WITH_NOTES");
    assert.equal(withNotes.blockingCount, 0);
    assert.equal(withNotes.noteCount, 1);
  }

  // 3. Malformed payload must NEVER downgrade to PASS
  const invalid = validateAndNormalizeReviewOutput({ verdict: "UNKNOWN", summary: "" });
  assert.equal(invalid.ok, false);

  // 4. Fallback JSON extraction from fenced block
  const extracted = extractReviewJsonFromText(
    'Here is my review.\n```json:workflow-review\n{"verdict":"PASS","summary":"LGTM","contractCheck":"Aligned","findings":[],"requiredChecks":["npm test"]}\n```\n',
  );
  assert.ok(extracted && typeof extracted === "object");
  const validated = validateAndNormalizeReviewOutput(extracted);
  assert.equal(validated.ok, true);
});

test("workflow-profiles defaults map local-only & magpie-only to Magpie openai-compatible and gate concurrency", async () => {
  const dataDir = makeTempDir("tedcub-wf-profiles-");
  try {
    const profilesFile = loadOrInitWorkflowProfiles(dataDir);
    assert.ok(fs.existsSync(path.join(dataDir, "workflow-profiles.json")));
    assert.equal(profilesFile.profiles["local-only"].stages.backend.primary.mode, "openai-compatible");
    assert.equal(
      profilesFile.profiles["local-only"].stages.backend.primary.baseUrl,
      MAGPIE_DEFAULT_BASE_URL,
    );
    assert.equal(profilesFile.profiles["magpie-only"].stages.research.primary.mode, "openai-compatible");
    assert.equal(
      profilesFile.profiles["magpie-only"].stages.research.primary.baseUrl,
      MAGPIE_DEFAULT_BASE_URL,
    );
    assert.deepEqual(profilesFile.concurrencyLimits, {
      "claude-cli": 3,
      "codex-cli": 3,
      "gemini-cli": 3,
      "local-model": 2,
      ollama: 2,
      "openai-compatible": 4,
    });

    assert.equal(
      resolveConcurrencyBucket({ mode: "openai-compatible", model: "local-model/local-current" }),
      "local-model",
    );
    assert.equal(
      resolveConcurrencyBucket({ mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" }),
      "openai-compatible",
    );

    // Two slots are available, so only the third task queues.
    const gate = new ProviderConcurrencyGate(profilesFile.concurrencyLimits);
    let active = 0;
    let peak = 0;
    let observedQueue = 0;
    const events: string[] = [];

    const runSlot = async (label: string) => {
      const release = await gate.acquire(
        { mode: "openai-compatible", model: "local-model/local-current" },
        {
          onQueued: (info) => {
            if (info.position > observedQueue) observedQueue = info.position;
          },
        },
      );
      active += 1;
      peak = Math.max(peak, active);
      events.push(`start:${label}`);
      await delay(40);
      events.push(`end:${label}`);
      active -= 1;
      release();
    };

    await Promise.all([runSlot("A"), runSlot("B"), runSlot("C")]);
    assert.equal(peak, 2);
    assert.equal(observedQueue, 1);
    assert.deepEqual(events.slice(0, 2), ["start:A", "start:B"]);
    assert.ok(events.indexOf("start:C") > events.indexOf("end:A"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("workflow-profiles host-verified inherits the configured default chain and preserves explicit overrides", (t) => {
  const dataDir = makeTempDir("tedcub-wf-host-profile-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  loadOrInitWorkflowProfiles(dataDir);
  const filePath = path.join(dataDir, "workflow-profiles.json");
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const custom = { mode: "openai-compatible", model: "custom-test" };
  const fallbacks = [{ mode: "codex-cli", model: "first" }, { mode: "claude-cli", model: "second" }];
  Object.assign(raw.profiles.default.stages.backend, { primary: custom, fallbacks });
  fs.writeFileSync(filePath, JSON.stringify(raw));
  const inherited = loadOrInitWorkflowProfiles(dataDir).profiles["host-verified"];
  assert.equal(inherited.hostAccess, true);
  assert.deepEqual(inherited.stages.backend.primary, custom);
  assert.deepEqual(inherited.stages.backend.fallbacks, fallbacks);

  // The order used in the config file must not affect inheritance.
  const manual = { mode: "codex-cli", model: "host-test" };
  const configured = normalizeProfilesFile({ profiles: {
    "host-verified": { stages: { backend: { primary: manual, fallbacks: [] } } },
    default: raw.profiles.default,
  } }).profiles["host-verified"];
  assert.deepEqual(configured.stages.backend.primary, manual);
  assert.deepEqual(configured.stages.backend.fallbacks, []);
});

test("workflow-profiles preflight requires an enabled read-only compatible candidate", () => {
  const profile = normalizeProfilesFile({}).profiles.default;
  const geminiOnly = validateProfileAgainstEnabledModes("default", profile, new Set(["gemini-cli"]));
  assert.equal(geminiOnly.ok, false);
  if (!geminiOnly.ok) assert.match(geminiOnly.error, /research.*review.*summary/);
  assert.deepEqual(validateProfileAgainstEnabledModes("default", profile, new Set(["gemini-cli", "codex-cli"]), {
    models: { research: { mode: "gemini-cli", model: "explicit" } },
  }), { ok: true });
});

const localCandidate = { mode: "openai-compatible", model: "local-model/local-current" } as const;

test("ProviderConcurrencyGate raises 1 to 3 and admits live waiters in FIFO order", async () => {
  const gate = new ProviderConcurrencyGate({ "local-model": 1 });
  const first = await gate.acquire(localCandidate);
  const admitted: string[] = [];
  const controller = new AbortController();
  const second = gate.acquire(localCandidate).then((release) => {
    admitted.push("second");
    return release;
  });
  const canceled = assert.rejects(
    gate.acquire(localCandidate, { signal: controller.signal }),
    /workflow_concurrency_aborted/,
  );
  const third = gate.acquire(localCandidate).then((release) => {
    admitted.push("third");
    return release;
  });
  const fourth = gate.acquire(localCandidate);
  controller.abort();
  await canceled;

  gate.updateLimits({ "local-model": 3 });
  assert.deepEqual(gate.getSnapshot()["local-model"], { limit: 3, active: 3, queued: 1 });
  const [releaseSecond, releaseThird] = await Promise.all([second, third]);
  assert.deepEqual(admitted, ["second", "third"]);
  first();
  first();
  const releaseFourth = await fourth;
  assert.deepEqual(gate.getSnapshot()["local-model"], { limit: 3, active: 3, queued: 0 });
  releaseSecond();
  releaseThird();
  releaseFourth();
});

test("ProviderConcurrencyGate lowers 3 to 1 without admitting queued work until all old slots release", async () => {
  const gate = new ProviderConcurrencyGate({ "local-model": 3 });
  const active = await Promise.all(Array.from({ length: 3 }, () => gate.acquire(localCandidate)));
  const waiting = gate.acquire(localCandidate);
  gate.updateLimits({ "local-model": 1 });
  for (let i = 0; i < 2; i++) {
    active[i]();
    assert.deepEqual(gate.getSnapshot()["local-model"], { limit: 1, active: 2 - i, queued: 1 });
  }
  active[2]();
  const release = await waiting;
  assert.deepEqual(gate.getSnapshot()["local-model"], { limit: 1, active: 1, queued: 0 });
  release();

  gate.updateLimits({ "local-model": NaN, "claude-cli": 0, "codex-cli": -2, "gemini-cli": Infinity });
  for (const bucket of ["local-model", "claude-cli", "codex-cli", "gemini-cli"]) {
    assert.equal(gate.getLimit(bucket), 1);
  }
  gate.updateLimits();
  assert.equal(gate.getLimit("local-model"), 2);
});

async function waitForProfilesReload(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "timed out waiting for workflow profile reload");
    await delay(20);
  }
}

test("WorkflowRunner watches atomic profile replacements, retains valid state on malformed JSON, and recovers", async (t) => {
  const dataDir = makeTempDir("tedcub-wf-profile-reload-");
  const kernel = makeKernel(dataDir);
  const profilesPath = path.join(dataDir, "workflow-profiles.json");
  const writeProfiles = (limit: number, active: string, atomic: boolean) => {
    const content = JSON.stringify({ active, concurrencyLimits: { "local-model": limit } });
    if (atomic) {
      fs.writeFileSync(`${profilesPath}.new`, content);
      fs.renameSync(`${profilesPath}.new`, profilesPath);
    } else {
      fs.writeFileSync(profilesPath, content);
    }
  };
  writeProfiles(1, "local-only", false);
  const runner = new WorkflowRunner({ kernel, dataDir });
  const warn = t.mock.method(console, "warn", () => {});
  try {
    const gate = runner.getConcurrencyGate();
    const first = await gate.acquire(localCandidate);
    const second = gate.acquire(localCandidate);
    const third = gate.acquire(localCandidate);

    writeProfiles(2, "magpie-only", true);
    await waitForProfilesReload(() => gate.getSnapshot()["local-model"].active === 2);
    const releaseSecond = await second;
    assert.deepEqual(gate.getSnapshot()["local-model"], { limit: 2, active: 2, queued: 1 });

    const broken = '{"concurrencyLimits":';
    fs.writeFileSync(profilesPath, broken);
    await waitForProfilesReload(() => warn.mock.callCount() > 0);
    assert.match(String(warn.mock.calls[0].arguments[0]), /workflow-profiles\.json/);
    assert.deepEqual(gate.getSnapshot()["local-model"], { limit: 2, active: 2, queued: 1 });
    assert.equal(runner.getProfilesFile().active, "magpie-only");
    assert.equal(runner.getProfilesFile().concurrencyLimits?.["local-model"], 2);
    assert.equal(fs.readFileSync(profilesPath, "utf8"), broken);

    writeProfiles(3, "default", true);
    await waitForProfilesReload(() => gate.getSnapshot()["local-model"].active === 3);
    const releaseThird = await third;
    first();
    releaseSecond();
    releaseThird();

    runner.dispose();
    writeProfiles(1, "local-only", false);
    await delay(300);
    assert.equal(gate.getLimit("local-model"), 3, "dispose stops automatic reloads");
    assert.equal(runner.getProfilesFile().active, "local-only");
    assert.equal(gate.getLimit("local-model"), 1, "explicit read synchronizes the gate");
  } finally {
    runner.dispose();
    kernel.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("WorkflowRunner's watcher does not keep an idle Node process alive", () => {
  const dataDir = makeTempDir("tedcub-wf-profile-exit-");
  try {
    execFileSync(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e", `
        import { SopKernel } from "@chat-sop/sop-kernel";
        import { WorkflowRunner } from ${JSON.stringify(new URL("./workflow-runner.ts", import.meta.url).href)};
        const dataDir = process.argv[1];
        const kernel = new SopKernel({ dataDir, rolloverSoftTokenLimit: 200_000, rolloverWindowTurns: 8 });
        new WorkflowRunner({ kernel, dataDir });
        kernel.dispose();
      `, dataDir,
    ], { stdio: "inherit", timeout: 5000 });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("buildCliInvocation wires non-interactive permissions, effort, and MCP for claude-cli and codex-cli", () => {
  const claude = buildCliInvocation("claude-cli", {
    model: "claude-opus-4-6",
    prompt: "review code",
    effort: "high",
    authPreset: "workspace",
    additionalDirectories: ["/media/data"],
    mcpConfigPath: "/tmp/tedcub-mcp.json",
    rawSessionId: "sess_123",
  });
  assert.ok(claude.args.includes("--effort"));
  assert.equal(claude.args[claude.args.indexOf("--effort") + 1], "high");
  assert.equal(claude.args[claude.args.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.equal(claude.args[claude.args.indexOf("--mcp-config") + 1], "/tmp/tedcub-mcp.json");
  assert.equal(claude.args[claude.args.indexOf("--resume") + 1], "sess_123");
  assert.equal(claude.args[claude.args.indexOf("--add-dir") + 1], "/media/data");

  const claudeRo = buildCliInvocation("claude-cli", {
    prompt: "research",
    authPreset: "readonly",
  });
  assert.equal(claudeRo.args[claudeRo.args.indexOf("--permission-mode") + 1], "plan");

  const codex = buildCliInvocation("codex-cli", {
    model: "gpt-5.4",
    prompt: "implement backend",
    effort: "max",
    authPreset: "workspace",
    additionalDirectories: ["/media/data"],
    mcpServers: [
      {
        name: "tedcub-memory",
        type: "http",
        url: "http://127.0.0.1:3789/api/mcp/bridge",
        headers: [{ name: "X-Tedcub-Room", value: "room_1" }],
      },
    ],
  });
  assert.ok(codex.args.includes("-s"));
  assert.equal(codex.args[codex.args.indexOf("-s") + 1], "workspace-write");
  assert.ok(codex.args.includes('approval_policy="never"'));
  assert.ok(codex.args.includes('mcp_servers.tedcub-memory.tools.tedcub_workflow.approval_mode="approve"'));
  assert.ok(!codex.args.some((arg) => arg.includes('default_tools_approval_mode="approve"')));
  assert.ok(codex.args.includes('model_reasoning_effort="xhigh"'));
  assert.ok(codex.args.includes('sandbox_workspace_write.writable_roots=["/media/data"]'));
  assert.ok(
    codex.args.some((a) => a.includes('mcp_servers.tedcub-memory.url="http://127.0.0.1:3789/api/mcp/bridge"')),
  );
  assert.ok(
    codex.args.some((a) => a.includes('mcp_servers.tedcub-memory.http_headers={ "X-Tedcub-Room" = "room_1" }')),
  );

  const codexResumeRo = buildCliInvocation("codex-cli", {
    prompt: "re-review",
    rawSessionId: "thread_abc",
    authPreset: "readonly",
  });
  assert.equal(codexResumeRo.args[0], "exec");
  assert.equal(codexResumeRo.args[1], "resume");
  assert.equal(codexResumeRo.args[2], "thread_abc");
  assert.ok(codexResumeRo.args.includes('sandbox_mode="read-only"'));
});

test("YAML roundtrip and run.yaml restart recovery preserve waiting_gate/awaiting_final_review and pause running", async () => {
  const dataDir = makeTempDir("tedcub-wf-store-");
  try {
    const sample = {
      str: "hello\nworld: #test",
      empty: "",
      boolT: true,
      boolF: false,
      nil: null,
      num: 42,
      nested: { arr: [{ a: 1, b: "two" }, { a: 2, b: "" }] },
    };
    const yaml = serializeYaml(sample);
    const parsed = parseYaml(yaml);
    assert.deepEqual(parsed, sample);

    const store = new WorkflowRunStore(dataDir);
    const makeRun = (runId: string, status: WorkflowRunState["status"]): WorkflowRunState => ({
      schemaVersion: 1,
      runId,
      revision: 1,
      projectSlug: "demo",
      projectRoomId: "room_proj",
      projectRoot: "/tmp/demo",
      task: "test task",
      profileName: "default",
      status,
      currentStage: status === "running" ? "dev" : null,
      currentRound: 1,
      autoRoundsUsed: 0,
      createdAt: "2026-12-16T10:00:00.000Z",
      updatedAt: "2026-12-16T10:00:00.000Z",
      options: {
        useWorktree: true,
        baseRef: "HEAD",
        maxRounds: 5,
        gateMode: "human",
        skipFrontend: false,
        skipBackend: false,
      },
      worktrees: { backend: null, frontend: null },
      stages: {
        research: { status: "done", activeSubRoomId: null, supersededSubRoomIds: [], attempts: [], latestOutputExcerpt: null },
        backend: { status: status === "running" ? "running" : "done", activeSubRoomId: null, supersededSubRoomIds: [], attempts: [], latestOutputExcerpt: null },
        frontend: { status: "done", activeSubRoomId: null, supersededSubRoomIds: [], attempts: [], latestOutputExcerpt: null },
        review: { status: "done", activeSubRoomId: null, supersededSubRoomIds: [], attempts: [], latestOutputExcerpt: null },
        summary: { status: status === "awaiting_final_review" ? "done" : "pending", activeSubRoomId: null, supersededSubRoomIds: [], attempts: [], latestOutputExcerpt: null },
      },
      reviews: [],
      activeGate:
        status === "waiting_gate"
          ? {
              gateId: "gate_1",
              round: 1,
              reason: "review_passed",
              humanOnly: true,
              recommendedChoice: "summarize",
              allowedChoices: ["summarize", "stop"],
              summary: "Approve summary?",
              blockingCount: 0,
              noteCount: 0,
              openedAt: "2026-12-16T10:00:00.000Z",
            }
          : null,
      gateDecisions: [],
      finalReview: {
        summarySubRoomId: null,
        summaryExcerpt: null,
        overlappingFiles: [],
        finalizedBy: null,
        finalizedAt: null,
      },
    });

    store.saveRun(makeRun("wf_run_running", "running"));
    store.saveRun(makeRun("wf_run_gate", "waiting_gate"));
    store.saveRun(makeRun("wf_run_final", "awaiting_final_review"));
    store.saveRun(makeRun("wf_run_done", "done"));

    // Fresh store simulates process restart
    const storeAfterRestart = new WorkflowRunStore(dataDir);
    const { runs: recovered, interruptedRunIds } = storeAfterRestart.loadAllRunsForStartupRecovery();
    const byId = new Map(recovered.map((r) => [r.runId, r]));

    assert.deepEqual(interruptedRunIds, ["wf_run_running"]);
    assert.equal(byId.get("wf_run_running")?.status, "paused");
    assert.equal(byId.get("wf_run_running")?.pauseReason, "server_restarted_mid_stage");
    assert.equal(byId.get("wf_run_running")?.stages.backend.status, "pending");

    assert.equal(byId.get("wf_run_gate")?.status, "waiting_gate");
    assert.equal(byId.get("wf_run_gate")?.activeGate?.gateId, "gate_1");

    assert.equal(byId.get("wf_run_final")?.status, "awaiting_final_review");

    const runner = new WorkflowRunner({ kernel: makeKernel(dataDir), dataDir });
    try {
      for (const [runId, status] of [
        ["wf_run_running", "paused"],
        ["wf_run_gate", "waiting_gate"],
        ["wf_run_final", "awaiting_final_review"],
        ["wf_run_done", "done"],
      ]) {
        const res = await runner.pauseRun(runId);
        assert.equal(res.statusCode, 409);
        assert.ok(res.message.includes(status));
        assert.equal(runner.getRun(runId)?.status, status);
      }
      assert.equal((await runner.pauseRun("wf_missing")).statusCode, 404);
    } finally {
      runner.dispose();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("isHiddenChildSubRoom hides workflow sub-rooms for direct & group parent rooms and SquadPipelineRunner ignores workflow rooms", async () => {
  const dataDir = makeTempDir("tedcub-wf-squad-iso-");
  try {
    const kernel = makeKernel(dataDir);
    const directParent = kernel.createRoom({
      name: "tedcub · 项目 bot",
      kind: "direct",
    });
    const groupParent = kernel.createRoom({
      name: "研发协作群",
      kind: "group",
    });
    const wfChild = kernel.createWorkflowStageSubRoom({
      projectRoomId: directParent.id,
      runId: "wf_abc",
      stage: "backend",
      attempt: 1,
      title: "[后端] wf_abc",
      role: "后端开发",
      systemPrompt: "后端开发阶段",
      authState: {
        preset: "workspace",
        allowedDirectories: [dataDir],
        updatedAt: new Date().toISOString(),
      },
    });
    const squadPersona = kernel.createPersona({
      name: "分线搭档 A",
      avatar: "🤖",
      role: "研发",
      bio: "",
      systemPrompt: "分线搭档",
    });
    const squadChild = kernel.ensureDirectRoomForPersona(squadPersona.id, groupParent.id);

    const activeParentIds = new Set([directParent.id, groupParent.id]);
    assert.equal(isHiddenChildSubRoom(directParent, activeParentIds), false);
    assert.equal(isHiddenChildSubRoom(groupParent, activeParentIds), false);
    assert.equal(isHiddenChildSubRoom(wfChild, activeParentIds), true);
    assert.equal(isHiddenChildSubRoom(squadChild, activeParentIds), true);

    // Even if parent is missing from activeParentIds, workflow sub-rooms stay hidden
    assert.equal(isHiddenChildSubRoom(wfChild, new Set()), true);
    assert.ok(wfChild.personas[0]?.systemPrompt.includes(WORKFLOW_STAGE_MARKER));

    // SquadPipelineRunner must never stop/touch workflow sub-rooms
    const squadRunner = new SquadPipelineRunner({
      kernel,
      engine: {} as any,
      activeTurnHub: {
        isActive: () => false,
        getStatus: () => null,
        abort: () => false,
        subscribeGlobalStatus: () => () => {},
      } as any,
    });
    const stopRes = await squadRunner.stopFlowByRoom(wfChild.id, "member");
    assert.equal(stopRes.stopped, false, "SquadPipelineRunner.stop must ignore workflow sub-rooms");
    assert.equal(stopRes.groupRoomId, null);

    // Workflow sub-room remains untouched and unarchived
    const afterWf = kernel.getRoom(wfChild.id);
    assert.equal(Boolean(afterWf?.archived), false);
    assert.equal(afterWf?.subRoomOrigin, "workflow");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("End-to-end 5-stage pipeline: worktree isolation, review->same-subroom repair, overlap scan, humanOnly 403 gate, restart recovery, archive & cleanup", async () => {
  const dataDir = makeTempDir("tedcub-wf-e2e-data-");
  const repoDir = makeTempDir("tedcub-wf-e2e-repo-");
  const worktreeBaseDir = makeTempDir("tedcub-wf-e2e-wt-");

  try {
    await initSandboxGitRepo(repoDir);
    const initialCommit = await gitStdout(repoDir, ["rev-parse", "HEAD"]);
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({
      name: "sandbox · 项目 bot",
      kind: "direct",
    });

    const stageSubRooms = new Map<string, string[]>();
    let backendCalls = 0;
    let reviewCalls = 0;
    const observedCwds = new Map<WorkflowStageId, string>();

    let runner!: WorkflowRunner;
    runner = new WorkflowRunner({
      kernel,
      dataDir,
      worktreeBaseDir,
      getEnabledModes: () => new Set(["openai-compatible", "claude-cli", "codex-cli", "gemini-cli"]),
      executeTurn: async (req): Promise<{ ok: boolean; text: string }> => {
        const list = stageSubRooms.get(req.stage) || [];
        list.push(req.subRoomId);
        stageSubRooms.set(req.stage, list);
        observedCwds.set(req.stage, req.cwd);

        // Append assistant output into stage sub-room to verify history preservation
        kernel.recordRoomMessage(req.subRoomId, {
          role: "user",
          content: `[stage=${req.stage}] ${req.prompt.slice(0, 120)}`,
        });

        let text = "";
        if (req.stage === "research") {
          assert.equal(req.authPreset, "readonly");
          text = "Research contract: fix backend/math.js add(a,b) -> a+b and update frontend/view.js.";
        } else if (req.stage === "backend") {
          backendCalls += 1;
          assert.equal(req.authPreset, "workspace");
          assert.notEqual(req.cwd, repoDir, "backend must execute inside isolated worktree, not main repo");
          if (backendCalls === 1) {
            // Deliberately introduce/keep P1 bug on round 1 + touch shared.txt to verify overlap detection
            fs.writeFileSync(
              path.join(req.cwd, "backend", "math.js"),
              "export function add(a, b) { return a - b; } // still buggy\n",
              "utf8",
            );
            fs.writeFileSync(path.join(req.cwd, "shared.txt"), "backend change\n", "utf8");
            text = "Backend round 1 complete (bug still present).";
          } else {
            // Repair on round 2 inside the SAME sub-room and SAME worktree
            fs.writeFileSync(
              path.join(req.cwd, "backend", "math.js"),
              "export function add(a, b) { return a + b; }\n",
              "utf8",
            );
            text = "Backend repaired add(a, b) -> a + b.";
          }
        } else if (req.stage === "frontend") {
          assert.equal(req.authPreset, "workspace");
          assert.notEqual(req.cwd, repoDir, "frontend must execute inside isolated worktree, not main repo");
          fs.writeFileSync(
            path.join(req.cwd, "frontend", "view.js"),
            "export function renderTitle(name) { return `Welcome ${name}`; }\n",
            "utf8",
          );
          fs.writeFileSync(path.join(req.cwd, "shared.txt"), "frontend change\n", "utf8");
          text = "Frontend view updated.";
        } else if (req.stage === "review") {
          reviewCalls += 1;
          assert.equal(req.authPreset, "readonly");
          if (reviewCalls === 1) {
            // Submit structured review via tool host channel (P1 bug in backend)
            const submitRes = await runner.submitStructuredReview(
              req.subRoomId,
              {
                verdict: "CHANGES_REQUESTED",
                summary: "Round 1: backend/math.js still subtracts instead of adding",
                contractCheck: "Backend math.add breaks contract",
                requiredChecks: ["node --test"],
                findings: [
                  {
                    severity: "P1",
                    owner: "backend",
                    category: "core_blocker",
                    location: "backend/math.js:1",
                    problem: "add(a, b) returns a - b",
                    suggestion: "Return a + b",
                    introducedInRound: true,
                  },
                ],
              },
            );
            assert.equal(submitRes.ok, true);
            text = "Submitted structured review via tool: CHANGES_REQUESTED (1 P1).";
          } else {
            // Round 2: verify fix landed in backend worktree and pass via fenced JSON fallback
            const backendWt = runner.getRun(req.runId)?.worktrees.backend?.path;
            assert.ok(backendWt);
            const content = fs.readFileSync(path.join(backendWt, "backend", "math.js"), "utf8");
            assert.ok(content.includes("return a + b;"), "backend fix must exist before round 2 review");
            text = [
              "Round 2 review passed.",
              "```json:workflow-review",
              JSON.stringify({
                verdict: "PASS_WITH_NOTES",
                summary: "Fix verified, minor note only",
                contractCheck: "All contracts aligned",
                requiredChecks: ["node --test"],
                findings: [
                  {
                    severity: "P2",
                    owner: "frontend",
                    category: "edge_case_nitpick",
                    location: "frontend/view.js:1",
                    problem: "Optional JSDoc",
                    suggestion: "Optional",
                    introducedInRound: false,
                  },
                ],
              }),
              "```",
            ].join("\n");
          }
        } else if (req.stage === "summary") {
          assert.equal(req.authPreset, "readonly");
          text = "Final Summary: backend math fixed, frontend updated, shared.txt overlap flagged for human merge.";
        }

        kernel.recordRoomMessage(req.subRoomId, {
          role: "assistant",
          content: text,
        });
        return { ok: true, text };
      },
    });

    // Start run in human gate mode
    const started = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: repoDir,
      task: "Fix math.js add bug and update greeting",
      profile: "magpie-only",
      useWorktree: true,
      gateMode: "human",
      maxRounds: 5,
    });

    const atGate = await runner.waitForSettled(started.runId, 15_000);
    assert.ok(atGate);
    assert.equal(atGate.status, "waiting_gate", "Should pause at human gate after review passes");
    assert.equal(atGate.activeGate?.humanOnly, true);
    assert.equal(atGate.reviews.length, 2);
    assert.equal(atGate.reviews[0].verdict, "CHANGES_REQUESTED");
    assert.equal(atGate.reviews[0].blockingCount, 1);
    assert.equal(atGate.reviews[1].verdict, "PASS_WITH_NOTES");
    assert.equal(atGate.reviews[1].blockingCount, 0);

    // Criterion #4: same backend & review subRoomId reused across repair loop (no new room created!)
    const backendRoomIds = stageSubRooms.get("backend") || [];
    assert.equal(backendRoomIds.length, 2);
    assert.equal(backendRoomIds[0], backendRoomIds[1], "Repair must continue in exact same backend sub-room");
    const reviewRoomIds = stageSubRooms.get("review") || [];
    assert.equal(reviewRoomIds.length, 2);
    assert.equal(reviewRoomIds[0], reviewRoomIds[1], "Re-review must continue in exact same review sub-room");

    // Criterion #4: Main workspace untouched & zero auto commits
    assert.equal(await gitStdout(repoDir, ["status", "--porcelain"]), "", "Main repo must remain clean");
    assert.equal(await gitStdout(repoDir, ["rev-parse", "HEAD"]), initialCommit, "No git commit allowed in main repo");
    assert.equal(
      await gitStdout(atGate.worktrees.backend!.path, ["rev-parse", "HEAD"]),
      initialCommit,
      "No git commit allowed in backend worktree",
    );
    assert.equal(
      await gitStdout(atGate.worktrees.frontend!.path, ["rev-parse", "HEAD"]),
      initialCommit,
      "No git commit allowed in frontend worktree",
    );

    // Criterion #2: All created stage sub-rooms are hidden from main sidebar
    const allRooms = kernel.listRooms();
    const activeParentIds = new Set(allRooms.filter((r) => !r.parentGroupId).map((r) => r.id));
    const visibleSidebarRooms = allRooms.filter((r) => !isHiddenChildSubRoom(r, activeParentIds));
    assert.deepEqual(
      visibleSidebarRooms.map((r) => r.id),
      [projectRoom.id],
      "Zero workflow sub-room leaks in left sidebar",
    );

    // Criterion #6: humanOnly gate rejects project-bot with 403 via tedcub_workflow tool
    const toolHost = runner.createToolHost();
    const botReject = await toolHost.answerGate({
      callerRoomId: projectRoom.id,
      runId: started.runId,
      gateId: atGate.activeGate!.gateId,
      choice: "summarize",
      decidedBy: "project-bot",
    });
    assert.equal(botReject.ok, false);
    assert.equal(botReject.statusCode, 403);

    // Human approves entering summary
    const humanOk = await runner.answerGate({
      runId: started.runId,
      gateId: atGate.activeGate!.gateId,
      choice: "summarize",
      decidedBy: "human",
    });
    assert.equal(humanOk.ok, true);

    const atFinal = await runner.waitForSettled(started.runId, 15_000);
    assert.ok(atFinal);
    assert.equal(atFinal.status, "awaiting_final_review");
    assert.ok(
      atFinal.finalReview.overlappingFiles.includes("shared.txt"),
      "Overlap scanner must detect shared.txt touched by both backend and frontend",
    );
    assert.ok(
      !atFinal.finalReview.overlappingFiles.some((f) => f.startsWith("hared.txt")),
      "Porcelain parser must not strip first character of modified file paths",
    );
    assert.ok(atFinal.finalReview.summaryExcerpt?.includes("Final Summary"));

    // Criterion #6: Simulated server restart recovers full state from run.yaml
    const runnerAfterRestart = new WorkflowRunner({
      kernel,
      dataDir,
      worktreeBaseDir,
      getEnabledModes: () => new Set(["openai-compatible"]),
    });
    const recoveredRun = runnerAfterRestart.getRun(started.runId);
    assert.ok(recoveredRun);
    assert.equal(recoveredRun.status, "awaiting_final_review");
    assert.equal(recoveredRun.reviews.length, 2);
    assert.deepEqual(recoveredRun.finalReview.overlappingFiles, atFinal.finalReview.overlappingFiles);
    assert.equal(recoveredRun.stages.summary.status, "done");

    // Criterion #7: Worktrees & stage sub-rooms preserved before finalization
    assert.ok(fs.existsSync(recoveredRun.worktrees.backend!.path));
    assert.ok(fs.existsSync(recoveredRun.worktrees.frontend!.path));

    // Mark done -> archives all stage sub-rooms
    const doneRes = await runnerAfterRestart.finalizeRun({
      runId: started.runId,
      action: "mark_done",
    });
    assert.equal(doneRes.ok, true);
    assert.equal(doneRes.run?.status, "done");
    const runSubRooms = kernel.listWorkflowSubRoomsForRun(started.runId);
    assert.ok(runSubRooms.length >= 5);
    assert.ok(runSubRooms.every((r) => r.archived === true), "All stage sub-rooms must be archived on mark_done");

    // Cleanup worktrees without force -> 409 requiresConfirmation due to uncommitted edits
    const cleanupGuard = await runnerAfterRestart.finalizeRun({
      runId: started.runId,
      action: "cleanup_worktrees",
      force: false,
    });
    assert.equal(cleanupGuard.ok, false);
    assert.equal(cleanupGuard.statusCode, 409);
    assert.equal(cleanupGuard.requiresConfirmation, true);
    assert.ok(cleanupGuard.confirmationId);

    // Confirm the exact risk reported by the preflight.
    const cleanupOk = await runnerAfterRestart.finalizeRun({
      runId: started.runId,
      action: "cleanup_worktrees",
      force: true,
      confirmationId: cleanupGuard.confirmationId,
    });
    assert.equal(cleanupOk.ok, true);
    const wtList = await gitStdout(repoDir, ["worktree", "list"]);
    assert.ok(!wtList.includes(started.runId), "Worktrees must be removed from git worktree list");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(worktreeBaseDir, { recursive: true, force: true });
  }
});

test("Model candidate failover marks attempt 1 sub-room superseded and succeeds on attempt 2 replacement sub-room", async () => {
  const dataDir = makeTempDir("tedcub-wf-failover-data-");
  const repoDir = makeTempDir("tedcub-wf-failover-repo-");
  const worktreeBaseDir = makeTempDir("tedcub-wf-failover-wt-");

  try {
    await initSandboxGitRepo(repoDir);
    // Write custom profile with broken primary for research and working fallback[0]
    const profiles = loadOrInitWorkflowProfiles(dataDir);
    profiles.profiles["failover-test"] = {
      description: "Test primary failover",
      stages: {
        research: {
          primary: { mode: "openai-compatible", model: "broken/nonexistent-model" },
          fallbacks: [{ mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" }],
          sameModelRetries: 0,
          authPreset: "readonly",
        },
        backend: {
          primary: { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" },
          fallbacks: [],
          sameModelRetries: 0,
          authPreset: "workspace",
        },
        frontend: {
          primary: { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" },
          fallbacks: [],
          sameModelRetries: 0,
          authPreset: "workspace",
        },
        review: {
          primary: { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" },
          fallbacks: [],
          sameModelRetries: 0,
          authPreset: "readonly",
        },
        summary: {
          primary: { mode: "openai-compatible", model: "xiaomi/mimo-v2.6-pro" },
          fallbacks: [],
          sameModelRetries: 0,
          authPreset: "readonly",
        },
      },
    };
    fs.writeFileSync(
      path.join(dataDir, "workflow-profiles.json"),
      JSON.stringify(profiles, null, 2),
      "utf8",
    );

    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({
      name: "failover · 项目 bot",
      kind: "direct",
    });

    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      worktreeBaseDir,
      getEnabledModes: () => new Set(["openai-compatible"]),
      executeTurn: async (req) => {
        if (req.candidate.model === "broken/nonexistent-model") {
          kernel.recordRoomMessage(req.subRoomId, {
            role: "assistant",
            content: "Error: model unavailable",
          });
          return { ok: false, text: "", error: "404 model broken/nonexistent-model unavailable" };
        }
        if (req.stage === "review") {
          return {
            ok: true,
            text: '```json:workflow-review\n{"verdict":"PASS","summary":"OK","contractCheck":"Aligned","findings":[],"requiredChecks":["npm test"]}\n```',
          };
        }
        return { ok: true, text: `${req.stage} ok via ${req.candidate.model}` };
      },
    });

    const started = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: repoDir,
      task: "Test failover chain",
      profile: "failover-test",
      useWorktree: true,
      skipFrontend: true,
      gateMode: "human",
    });

    const settled = await runner.waitForSettled(started.runId, 15_000);
    assert.ok(settled);
    assert.equal(settled.status, "waiting_gate");

    const researchStage = settled.stages.research;
    assert.equal(researchStage.attempts.length, 2);
    assert.equal(researchStage.attempts[0].attempt, 1);
    assert.equal(researchStage.attempts[0].outcome, "superseded");
    assert.equal(researchStage.attempts[0].model, "broken/nonexistent-model");
    assert.equal(researchStage.attempts[1].attempt, 2);
    assert.equal(researchStage.attempts[1].outcome, "ok");
    assert.equal(researchStage.attempts[1].model, "xiaomi/mimo-v2.6-pro");
    assert.notEqual(researchStage.attempts[0].subRoomId, researchStage.attempts[1].subRoomId);
    assert.ok(researchStage.supersededSubRoomIds.includes(researchStage.attempts[0].subRoomId));

    const attempt1Room = kernel.getRoom(researchStage.attempts[0].subRoomId);
    const attempt2Room = kernel.getRoom(researchStage.attempts[1].subRoomId);
    assert.equal(attempt1Room?.workflowMeta?.status, "superseded");
    assert.equal(attempt2Room?.workflowMeta?.status, "active");
    assert.ok(kernel.getSegmentMessages(attempt1Room!.id).messages.length >= 1, "Superseded room must retain history");

    // Verify persisted in run.yaml
    const reloaded = new WorkflowRunStore(dataDir).loadRun(started.projectSlug, started.runId);
    assert.equal(reloaded?.stages.research.attempts.length, 2);

    // Cleanup worktree
    await runner.stopRun(started.runId, "test complete");
    await runner.finalizeRun({ runId: started.runId, action: "cleanup_worktrees", force: true });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(worktreeBaseDir, { recursive: true, force: true });
  }
});

test("Multi-draft concurrent runs in same direct project room stay isolated and honor local-model concurrency cap", async (t) => {
  const dataDir = makeTempDir("tedcub-wf-multi-data-");
  const repoDir = makeTempDir("tedcub-wf-multi-repo-");
  const worktreeBaseDir = makeTempDir("tedcub-wf-multi-wt-");

  try {
    await initSandboxGitRepo(repoDir);
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({
      name: "multi-draft · 项目 bot",
      kind: "direct",
    });

    let activeLocal = 0;
    let peakLocal = 0;

    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      worktreeBaseDir,
      getEnabledModes: () => new Set(["openai-compatible"]),
      executeTurn: async (req) => {
        if (req.candidate.model.startsWith("local-model/")) {
          activeLocal += 1;
          peakLocal = Math.max(peakLocal, activeLocal);
        }
        await new Promise((r) => setTimeout(r, 25));
        if (req.stage === "backend") {
          fs.writeFileSync(
            path.join(req.cwd, "backend", `${req.runId}.txt`),
            `written by ${req.runId}\n`,
            "utf8",
          );
        }
        if (req.candidate.model.startsWith("local-model/")) {
          activeLocal -= 1;
        }
        if (req.stage === "review") {
          return {
            ok: true,
            text: '```json:workflow-review\n{"verdict":"PASS","summary":"Looks good","contractCheck":"Aligned","findings":[],"requiredChecks":["npm test"]}\n```',
          };
        }
        return { ok: true, text: `done ${req.runId}/${req.stage}` };
      },
    });
    t.after(() => runner.dispose());

    const runs = await Promise.all(["Draft A", "Draft B", "Draft C"].map((task) =>
      runner.startRun({
        projectRoomId: projectRoom.id,
        projectRoot: repoDir,
        task,
        profile: "local-only",
        useWorktree: true,
        skipFrontend: true,
        gateMode: "human",
      })));

    const settled = await Promise.all(runs.map((run) => runner.waitForSettled(run.runId, 20_000)));

    assert.equal(peakLocal, 2, "three concurrent drafts must share two local-model slots");
    assert.equal(new Set(settled.map((run) => run?.worktrees.backend?.path)).size, runs.length);
    assert.equal(new Set(settled.map((run) => run?.worktrees.backend?.branch)).size, runs.length);
    for (const run of settled) {
      assert.equal(run?.status, "waiting_gate");
      const worktree = run.worktrees.backend;
      assert.ok(worktree);
      for (const draft of runs) {
        assert.equal(
          fs.existsSync(path.join(worktree.path, "backend", `${draft.runId}.txt`)),
          draft.runId === run.runId,
        );
      }
    }

    // Sidebar still shows only the single projectRoom
    const allRooms = kernel.listRooms();
    const activeParentIds = new Set(allRooms.filter((r) => !r.parentGroupId).map((r) => r.id));
    const visible = allRooms.filter((r) => !isHiddenChildSubRoom(r, activeParentIds));
    assert.deepEqual(visible.map((r) => r.id), [projectRoom.id]);

    for (const { runId: id } of runs) {
      await runner.stopRun(id, "cleanup");
      await runner.finalizeRun({ runId: id, action: "cleanup_worktrees", force: true });
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(worktreeBaseDir, { recursive: true, force: true });
  }
});

test("WorkflowRunner pauses an active turn and resumes the same stage after cancellation settles", { timeout: 5000 }, async (t) => {
  const dataDir = makeTempDir("tedcub-wf-pause-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const kernel = makeKernel(dataDir);
  const projectRoom = kernel.createRoom({ name: "Pause Project", kind: "direct" });
  let recordBackendSignal!: (signal: AbortSignal) => void;
  const backendStarted = new Promise<AbortSignal>((resolve) => { recordBackendSignal = resolve; });
  let finishCancelledTurn!: () => void;
  const cancelledTurn = new Promise<void>((resolve) => { finishCancelledTurn = resolve; });
  const backendRooms: string[] = [];
  const abortedRooms: string[] = [];
  const runner = new WorkflowRunner({
    kernel,
    dataDir,
    engine: {
      abortRoomTurn(subRoomId: string) {
        abortedRooms.push(subRoomId);
        return true;
      },
    } as WorkflowRunnerDeps["engine"],
    getEnabledModes: () => new Set(["openai-compatible", "gemini-cli", "codex-cli", "claude-cli"]),
    executeTurn: async (req) => {
      if (req.stage === "backend") {
        backendRooms.push(req.subRoomId);
        if (backendRooms.length === 1) {
          recordBackendSignal(req.signal);
          await cancelledTurn;
          throw req.signal.reason;
        }
      }
      if (req.stage === "review") {
        return {
          ok: true,
          text: '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"OK","findings":[],"requiredChecks":["npm test"]}\n```',
        };
      }
      return { ok: true, text: `completed ${req.stage}` };
    },
  });
  t.after(() => runner.dispose());
  const statuses: Array<WorkflowRunState["status"]> = [];
  const unsubscribe = runner.subscribe(({ event }) => {
    if (event.type === "workflow_run_updated") statuses.push(event.run.status);
  });
  t.after(unsubscribe);
  const started = await runner.startRun({
    projectRoomId: projectRoom.id,
    projectRoot: dataDir,
    task: "Pause and resume backend",
    useWorktree: false,
    skipFrontend: true,
    gateMode: "human",
  });
  const signal = await backendStarted;
  const before = runner.getRun(started.runId)!;
  try {
    const paused = await runner.pauseRun(started.runId, "  等待复核  ");
    assert.equal(paused.statusCode, 200);
    assert.equal(paused.run?.status, "paused");
    assert.equal(paused.run?.pauseReason, "等待复核");
    assert.equal(paused.run?.currentStage, "dev");
    assert.equal(paused.run?.currentRound, before.currentRound);
    assert.deepEqual(paused.run?.stages.research, before.stages.research);
    assert.deepEqual(paused.run?.worktrees, before.worktrees);
    assert.equal(paused.run?.stages.backend.status, "pending");
    assert.equal(paused.run?.stages.backend.queueReason, null);
    assert.equal(paused.run?.stages.backend.activeSubRoomId, backendRooms[0]);
    assert.equal(signal.aborted, true);
    assert.deepEqual(abortedRooms, [backendRooms[0]]);
    assert.equal(new WorkflowRunStore(dataDir).loadRun(started.projectSlug, started.runId)?.status, "paused");
    assert.equal(statuses.at(-1), "paused");
    assert.equal((await runner.pauseRun(started.runId)).statusCode, 409);

    const resumed = runner.resumeRun(started.runId);
    const duplicateResume = runner.resumeRun(started.runId);
    assert.equal(runner.getRun(started.runId)?.status, "paused");
    finishCancelledTurn();
    assert.equal((await resumed).statusCode, 200);
    assert.equal((await duplicateResume).statusCode, 409);
    const settled = await runner.waitForSettled(started.runId, 3000);
    assert.equal(settled?.status, "waiting_gate");
    assert.equal(settled?.pauseReason, null);
    assert.equal(settled?.currentRound, before.currentRound);
    assert.deepEqual(settled?.stages.research, before.stages.research);
    assert.deepEqual(backendRooms, [backendRooms[0], backendRooms[0]]);
    assert.deepEqual(settled?.stages.backend.attempts.map(({ outcome }) => outcome), ["aborted", "ok"]);
    assert.ok(!statuses.includes("failed") && !statuses.includes("stopped"));
    assert.equal((await runner.pauseRun(started.runId)).statusCode, 409);
  } finally {
    finishCancelledTurn();
  }
});

for (const scenario of ["queued", "queued and reloaded", "rolled back", "retained"] as const) {
  test(`WorkflowRunner delivers required skills after pause with first turn ${scenario}`, { timeout: 5000 }, async (t) => {
    const dataDir = makeTempDir("tedcub-wf-pause-skills-");
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({ name: "Required Skills", kind: "direct" });
    const stageTurns: Array<{ subRoomId: string; prompt: string }> = [];
    const queued = scenario.startsWith("queued");
    const skillName = "pause-test-policy";
    const skillDir = path.join(dataDir, "skills", skillName);
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(skillPath, `---\nname: ${skillName}\ndescription: Required pause test policy\n---\nCheck pause recovery.\n`);
    const profiles = loadOrInitWorkflowProfiles(dataDir);
    profiles.concurrencyLimits = { ...profiles.concurrencyLimits, "codex-cli": 1 };
    for (const stage of Object.values(profiles.profiles.default.stages)) {
      stage.skills = { available: [], required: [] };
    }
    fs.writeFileSync(path.join(dataDir, "workflow-profiles.json"), JSON.stringify(profiles));
    let reachPausePoint!: () => void;
    const pausePoint = new Promise<void>((resolve) => { reachPausePoint = resolve; });
    let releaseTurn!: () => void;
    const heldTurn = new Promise<void>((resolve) => { releaseTurn = resolve; });
    const deps: WorkflowRunnerDeps = {
      kernel,
      dataDir,
      skillSearchDirs: [{ dir: path.dirname(skillDir), source: "test" }],
      executeTurn: async (req) => {
        if (req.stage === "backend" && req.prompt.includes("Hold provider slot")) {
          await heldTurn;
        } else if (req.stage === "backend") {
          stageTurns.push(req);
          if (!queued && stageTurns.length === 1) {
            const { message } = kernel.recordRoomMessage(req.subRoomId, { role: "user", content: req.prompt });
            reachPausePoint();
            await heldTurn;
            assert.equal(req.signal.aborted, true);
            if (scenario === "rolled back") {
              assert.ok(kernel.rollbackAbortedUserTurn(req.subRoomId, message.id));
            }
          }
        } else if (req.stage === "review") {
          return {
            ok: true,
            text: '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"OK","findings":[],"requiredChecks":["npm test"]}\n```',
          };
        }
        return { ok: true, text: `completed ${req.stage}` };
      },
    };
    const runner = new WorkflowRunner(deps);
    let activeRunner = runner;
    t.after(() => {
      releaseTurn();
      activeRunner.dispose();
      runner.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const input = { projectRoomId: projectRoom.id, useWorktree: false, skipFrontend: true } as const;
    const unsubscribe = runner.subscribe(({ event }) => {
      if (event.type === "workflow_run_updated" && event.run.task === "Check required skills" &&
          event.run.stages.backend.queueReason) {
        reachPausePoint();
      }
    });
    t.after(unsubscribe);
    let holderId: string | undefined;
    if (queued) {
      const holderDir = path.join(dataDir, "holder");
      fs.mkdirSync(holderDir);
      holderId = (await runner.startRun({ ...input, projectRoot: holderDir, task: "Hold provider slot" })).runId;
    }
    const { runId } = await runner.startRun({
      ...input, projectRoot: dataDir, task: "Check required skills",
      skills: { backend: { required: [skillName] } },
    });
    await pausePoint;
    assert.equal(stageTurns.length, queued ? 0 : 1);
    const paused = await runner.pauseRun(runId);
    const pausedRoomId = paused.run?.stages.backend.activeSubRoomId;
    assert.ok(pausedRoomId);
    releaseTurn();
    assert.equal((await runner.waitForSettled(runId, 1500))?.status, "paused");
    if (holderId) assert.equal((await runner.waitForSettled(holderId, 1500))?.status, "waiting_gate");
    assert.equal(kernel.getSegmentMessages(pausedRoomId).messages.length, scenario === "retained" ? 1 : 0);

    if (scenario === "queued and reloaded") {
      runner.dispose();
      activeRunner = new WorkflowRunner({ ...deps, kernel: makeKernel(dataDir) });
    }
    assert.equal((await activeRunner.resumeRun(runId)).statusCode, 200);
    assert.equal((await activeRunner.waitForSettled(runId, 1500))?.status, "waiting_gate");
    assert.equal(stageTurns.length, queued ? 1 : 2);
    assert.ok(stageTurns.every(({ subRoomId }) => subRoomId === pausedRoomId));
    if (!queued) assert.ok(stageTurns[0].prompt.includes(skillPath));
    assert.equal(stageTurns.at(-1)?.prompt.includes(skillPath), scenario !== "retained");
  });
}

for (const reload of [false, true]) {
  test(`WorkflowRunner resumes the active fallback after pause ${reload ? "with" : "without"} reload`, { timeout: 5000 }, async (t) => {
    const dataDir = makeTempDir("tedcub-wf-pause-fallback-");
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({ name: "Fallback Project", kind: "direct" });
    const explicitModel = { mode: "openai-compatible", model: "test/explicit" };
    const fallback = loadOrInitWorkflowProfiles(dataDir).profiles.default.stages.backend.primary;
    const calls: Array<{ model: string; subRoomId: string }> = [];
    let reachFallback!: () => void;
    const fallbackStarted = new Promise<void>((resolve) => { reachFallback = resolve; });
    let releaseFallback!: () => void;
    const heldFallback = new Promise<void>((resolve) => { releaseFallback = resolve; });
    const deps: WorkflowRunnerDeps = {
      kernel,
      dataDir,
      executeTurn: async (req) => {
        if (req.stage === "backend") {
          calls.push({ model: req.candidate.model, subRoomId: req.subRoomId });
          if (req.candidate.model === explicitModel.model) {
            return { ok: false, text: "", error: "401 Unauthorized" };
          }
          if (calls.length === 2) {
            reachFallback();
            await heldFallback;
            assert.equal(req.signal.aborted, true);
          }
        } else if (req.stage === "review") {
          return {
            ok: true,
            text: '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"OK","findings":[],"requiredChecks":["npm test"]}\n```',
          };
        }
        return { ok: true, text: `completed ${req.stage}` };
      },
    };
    const runner = new WorkflowRunner(deps);
    let activeRunner = runner;
    t.after(() => {
      releaseFallback();
      activeRunner.dispose();
      runner.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const { runId } = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: dataDir,
      task: "Pause the active fallback",
      useWorktree: false,
      skipFrontend: true,
      models: { backend: explicitModel },
    });
    await fallbackStarted;
    assert.deepEqual(calls.map(({ model }) => model), [explicitModel.model, fallback.model]);
    assert.notEqual(calls[0].subRoomId, calls[1].subRoomId);
    assert.equal((await runner.pauseRun(runId, "等待复核")).statusCode, 200);
    releaseFallback();
    assert.equal((await runner.waitForSettled(runId, 1500))?.status, "paused");
    if (reload) {
      runner.dispose();
      activeRunner = new WorkflowRunner({ ...deps, kernel: makeKernel(dataDir) });
    }
    const resumed = await activeRunner.resumeRun(runId);
    assert.equal(resumed.statusCode, 200);
    assert.equal((await activeRunner.waitForSettled(runId, 1500))?.status, "waiting_gate");
    assert.deepEqual(calls.slice(2), [calls[1]]);
    assert.deepEqual(activeRunner.getRun(runId)?.stages.backend.supersededSubRoomIds, [calls[0].subRoomId]);
  });
}

test("WorkflowRunner resumes a paused contract repair after reloading the run", { timeout: 5000 }, async (t) => {
  const dataDir = makeTempDir("tedcub-wf-pause-repair-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const kernel = makeKernel(dataDir);
  const projectRoom = kernel.createRoom({ name: "Repair Project", kind: "direct" });
  let recordContractSignal!: (signal: AbortSignal) => void;
  const contractStarted = new Promise<AbortSignal>((resolve) => { recordContractSignal = resolve; });
  let finishCancelledTurn!: () => void;
  const cancelledTurn = new Promise<void>((resolve) => { finishCancelledTurn = resolve; });
  t.after(finishCancelledTurn);
  const contractTurns: Array<{ subRoomId: string; prompt: string }> = [];
  const deps: WorkflowRunnerDeps = {
    kernel,
    dataDir,
    getEnabledModes: () => new Set(["openai-compatible", "gemini-cli", "codex-cli", "claude-cli"]),
    executeTurn: async (req) => {
      if (req.stage === "research") {
        contractTurns.push({ subRoomId: req.subRoomId, prompt: req.prompt });
        if (contractTurns.length === 2) {
          recordContractSignal(req.signal);
          await cancelledTurn;
        }
      }
      if (req.stage === "review") {
        return {
          ok: true,
          text: '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"OK","findings":[],"requiredChecks":["npm test"]}\n```',
        };
      }
      return { ok: true, text: `completed ${req.stage}` };
    },
  };
  const runner = new WorkflowRunner(deps);
  t.after(() => runner.dispose());
  const { runId } = await runner.startRun({
    projectRoomId: projectRoom.id,
    projectRoot: dataDir,
    task: "Pause contract repair",
    useWorktree: false,
    skipFrontend: true,
    gateMode: "human",
  });
  const atGate = await runner.waitForSettled(runId, 1500);
  assert.ok(atGate?.activeGate);
  const instruction = "沿用原接口并补齐错误语义";
  const decision = await runner.answerGate({
    runId,
    gateId: atGate.activeGate.gateId,
    choice: "instruct-contract",
    decidedBy: "human",
    reason: instruction,
  });
  assert.equal(decision.ok, true);
  const signal = await contractStarted;
  const paused = await runner.pauseRun(runId, "  ");
  assert.equal(paused.run?.pauseReason, "paused_by_user");
  assert.equal(paused.run?.currentStage, "repair");
  assert.equal(paused.run?.stages.research.status, "pending");
  assert.equal(signal.aborted, true);
  finishCancelledTurn();
  const afterCancel = await runner.waitForSettled(runId, 1500);
  assert.equal(afterCancel?.status, "paused");
  assert.equal(afterCancel?.stages.research.status, "pending");

  runner.dispose();
  const reloaded = new WorkflowRunner(deps);
  t.after(() => reloaded.dispose());
  assert.equal((await reloaded.resumeRun(runId)).statusCode, 200);
  const afterRepair = await reloaded.waitForSettled(runId, 1500);
  assert.equal(afterRepair?.status, "waiting_gate");
  assert.equal(afterRepair?.currentRound, paused.run?.currentRound);
  assert.equal(afterRepair?.stages.research.contractVersion, 2);
  assert.equal(afterRepair?.stages.backend.attempts.length, 2);
  assert.equal(contractTurns.length, 3);
  assert.equal(contractTurns[2].subRoomId, contractTurns[1].subRoomId);
  assert.ok(contractTurns[2].prompt.includes(instruction));
});

test("WorkflowRunner notificationMode quiet suppresses routine mother-room progress while preserving gates and final review", async () => {
  const dataDir = makeTempDir("tedcub-wf-notify-data-");
  const repoDir = makeTempDir("tedcub-wf-notify-repo-");
  const worktreeBaseDir = makeTempDir("tedcub-wf-notify-wt-");

  try {
    await initSandboxGitRepo(repoDir);
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({
      name: "Notify Project",
      kind: "direct",
    });
    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      worktreeBaseDir,
      getEnabledModes: () => new Set(["openai-compatible", "gemini-cli", "codex-cli", "claude-cli"]),
      executeTurn: async (req) => {
        if (req.stage === "review") {
          return {
            ok: true,
            text: '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"OK","findings":[],"requiredChecks":["npm test"]}\n```',
          };
        }
        return { ok: true, text: `completed ${req.stage}` };
      },
    });

    // 1) Default quiet mode: routine progress (research_done / dev_done) is suppressed; gate_opened & awaiting_final_review are delivered.
    const quietRun = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: repoDir,
      task: "Quiet mode check",
      profile: "default",
      useWorktree: false,
      skipFrontend: true,
      gateMode: "bot-auto",
    });
    const atQuietGate = await runner.waitForSettled(quietRun.runId, 15_000);
    assert.equal(atQuietGate?.status, "waiting_gate");
    const quietGate = atQuietGate!.activeGate!;
    await runner.answerGate({
      runId: quietRun.runId,
      gateId: quietGate.gateId,
      choice: "summarize",
      decidedBy: "project-bot",
      reason: "Independent review and the recorded checks support final review.",
    });
    const settledQuiet = await runner.waitForSettled(quietRun.runId, 15_000);
    assert.equal(settledQuiet?.status, "awaiting_final_review");

    const quietEvents = kernel
      .getSegmentMessages(projectRoom.id)
      .messages.map((m) => (m.meta || {}) as Record<string, unknown>)
      .filter((meta) => meta.source === "workflow" && meta.runId === quietRun.runId)
      .map((meta) => String(meta.workflowEvent || ""));
    assert.ok(!quietEvents.includes("research_done"), `quiet mode should suppress research_done, got: ${quietEvents.join(",")}`);
    assert.ok(!quietEvents.includes("dev_done"), `quiet mode should suppress dev_done, got: ${quietEvents.join(",")}`);
    assert.ok(quietEvents.includes("gate_opened"), "quiet mode must still emit gate_opened");
    assert.ok(quietEvents.includes("awaiting_final_review"), "quiet mode must still emit awaiting_final_review");

    // 2) Verbose mode: routine progress events are emitted to mother room.
    const verboseRun = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: repoDir,
      task: "Verbose mode check",
      profile: "default",
      useWorktree: false,
      skipFrontend: true,
      gateMode: "bot-auto",
      notificationMode: "verbose",
    });
    const atVerboseGate = await runner.waitForSettled(verboseRun.runId, 15_000);
    assert.equal(atVerboseGate?.status, "waiting_gate");
    const verboseGate = atVerboseGate!.activeGate!;
    await runner.answerGate({
      runId: verboseRun.runId,
      gateId: verboseGate.gateId,
      choice: "summarize",
      decidedBy: "project-bot",
      reason: "Independent review and the recorded checks support final review.",
    });
    const settledVerbose = await runner.waitForSettled(verboseRun.runId, 15_000);
    assert.equal(settledVerbose?.status, "awaiting_final_review");

    const verboseEvents = kernel
      .getSegmentMessages(projectRoom.id)
      .messages.map((m) => (m.meta || {}) as Record<string, unknown>)
      .filter((meta) => meta.source === "workflow" && meta.runId === verboseRun.runId)
      .map((meta) => String(meta.workflowEvent || ""));
    assert.ok(verboseEvents.includes("research_done"), "verbose mode should emit research_done");
    assert.ok(verboseEvents.includes("dev_done"), "verbose mode should emit dev_done");
    assert.ok(verboseEvents.includes("gate_opened"), "verbose mode should emit gate_opened");
    assert.ok(verboseEvents.includes("awaiting_final_review"), "verbose mode should emit awaiting_final_review");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(worktreeBaseDir, { recursive: true, force: true });
  }
});

test("resolveCodexNonExecServerRequest allows tedcub_workflow_submit_review elicitation and declines others", () => {
  assert.deepEqual(
    resolveCodexNonExecServerRequest("mcpServer/elicitation/request", {
      serverName: "tedcub-memory",
      message: "Allow tool tedcub_workflow_submit_review?",
    }),
    { action: "accept", content: {} },
  );
  assert.deepEqual(
    resolveCodexNonExecServerRequest("mcpServer/elicitation/request", {
      serverName: "tedcub-memory",
      _meta: { toolName: "tedcub_workflow_submit_review" },
    }),
    { action: "accept", content: {} },
  );
  assert.deepEqual(
    resolveCodexNonExecServerRequest("mcpServer/elicitation/request", {
      serverName: "tedcub-memory",
      message: "Allow tool tedcub_workspace?",
    }),
    { action: "decline" },
  );
  assert.deepEqual(
    resolveCodexNonExecServerRequest("mcpServer/elicitation/request", {
      serverName: "external-server",
      message: "Allow tool tedcub_workflow_submit_review?",
    }),
    { action: "decline" },
  );
  assert.deepEqual(
    resolveCodexNonExecServerRequest("item/tool/requestUserInput", {
      prompt: "anything",
    }),
    { decision: "decline" },
  );
});

test("Codex MCP approval is scoped to the exact server, tool and preset", () => {
  const method = "mcpServer/elicitation/request";
  const request = { serverName: "tedcub-memory", mode: "form", _meta: { tool_name: "tedcub_workflow" } };
  for (const preset of ["workspace", "full-auto"] as const) {
    assert.deepEqual(resolveCodexNonExecServerRequest(method, request, preset), { action: "accept", content: {} });
  }
  assert.deepEqual(resolveCodexNonExecServerRequest(method, request, "readonly"), { action: "decline" });
  assert.deepEqual(resolveCodexNonExecServerRequest(method, request, "readonly", true), { action: "accept", content: {} });
  assert.deepEqual(resolveCodexNonExecServerRequest(method, {
    ...request, mode: "url",
  }, "workspace"), { action: "decline" });
  assert.deepEqual(resolveCodexNonExecServerRequest(method, {
    serverName: "tedcub-memory", message: 'Allow the tedcub-memory MCP server to run tool "tedcub_workflow"?',
  }, "workspace"), { action: "accept", content: {} });
  assert.deepEqual(resolveCodexNonExecServerRequest(method, {
    ...request, serverName: "untrusted-tedcub-memory",
  }, "full-auto"), { action: "decline" });
  assert.deepEqual(resolveCodexNonExecServerRequest(method, {
    serverName: "tedcub-memory", message: "Allow tool tedcub_workflow_submit_review_spoof?",
  }, "readonly"), { action: "decline" });
});

test("workflow host permissions are persisted and scoped to each stage", async (t) => {
  const previousFuse = process.env.TEDCUB_LONG_TASK_HOST_NATIVE;
  delete process.env.TEDCUB_LONG_TASK_HOST_NATIVE;
  t.after(() => {
    if (previousFuse === undefined) delete process.env.TEDCUB_LONG_TASK_HOST_NATIVE;
    else process.env.TEDCUB_LONG_TASK_HOST_NATIVE = previousFuse;
  });
  const root = fs.realpathSync(makeTempDir("tedcub-wf-host-permissions-"));
  const kernel = makeKernel(path.join(root, "state"));
  const projectRoot = fs.mkdirSync(path.join(root, "project"), { recursive: true })!;
  const extra = fs.mkdirSync(path.join(root, "extra"), { recursive: true })!;
  const child = fs.mkdirSync(path.join(extra, "child"), { recursive: true })!;
  const symlink = path.join(root, "linked");
  fs.symlinkSync(extra, symlink);
  fs.symlinkSync("/etc", path.join(extra, "outside"));
  fs.writeFileSync(path.join(child, ".env"), "EXAMPLE=synthetic");
  const projectRoomId = kernel.createRoom({ name: "Host permissions", kind: "direct" }).id;
  const launchAttempts: Array<Parameters<typeof launchWorkflowLongTask>[0]> = [];
  const dataDir = path.join(root, "workflow");
  const prompts = new Map<string, Map<WorkflowStageId, string>>();
  const runner = new WorkflowRunner({
    kernel,
    dataDir,
    launchLongTask: async (input) => {
      launchAttempts.push(input);
      if (input.access.preset === "workspace") throw new WorkflowLongTaskSandboxError("sandbox unavailable");
      const logPath = path.join(input.runDir, "mock-host-task.log");
      fs.writeFileSync(logPath, `${input.cwd}\n`);
      return {
        taskId: "host-test", runId: input.runId, stage: input.stage, command: input.command, cwd: input.cwd,
        launchMode: "detached", logPath, metaPath: path.join(input.runDir, "mock-host-task.json"),
        isolationMode: input.access.hostNative ? "host-native" : "bwrap",
        status: "done", exitCode: 0, ownedByRun: true, startedAt: new Date().toISOString(),
      };
    },
    executeTurn: async ({ runId, stage, prompt }) => {
      const runPrompts = prompts.get(runId) ?? new Map<WorkflowStageId, string>();
      runPrompts.set(stage, prompt);
      prompts.set(runId, runPrompts);
      return {
        ok: true,
        text: stage === "review"
          ? '```json:workflow-review\n{"verdict":"PASS","summary":"Clean","contractCheck":"OK","findings":[],"requiredChecks":[]}\n```'
          : `completed ${stage}`,
      };
    },
  });
  t.after(() => {
    runner.dispose();
    kernel.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const input = {
    projectRoomId, projectRoot, task: "Verify deployment", constraints: "实测本地端口 4173 上的验收服务", useWorktree: false,
  };
  const host = runner.createToolHost();
  const options = [
    { profile: "default" },
    { profile: "default", extraAllowedDirectories: [extra, extra + "/"] },
    { profile: "host-verified", extraAllowedDirectories: [extra] },
    { profile: "host-verified", hostAccess: false },
    { profile: "default", hostAccess: true },
  ];

  const sample = path.join(projectRoot, "sample.txt");
  fs.writeFileSync(sample, "READ_ONLY_EVIDENCE\n");

  assert.deepEqual(runner.getProfilesFile().profiles["host-verified"].stages, runner.getProfilesFile().profiles.default.stages);
  for (const [index, optionsForRun] of options.entries()) {
    const result = await executeWorkflowTool(kernel, projectRoomId, {
      action: "start", ...input, ...optionsForRun,
    }, {
      ...host,
      startRun: async (request) => {
        const run = await runner.startRun(request);
        return { ok: true, message: run.runId };
      },
    });
    assert.equal(result.ok, true, result.text);
    const runId = result.text;
    const atGate = await runner.waitForSettled(runId, 5_000);
    assert.equal(atGate?.status, "waiting_gate", JSON.stringify(atGate?.stages));
    await runner.answerGate({
      runId,
      gateId: atGate!.activeGate!.gateId,
      choice: "summarize",
      decidedBy: "human",
    });
    const finished = (await runner.waitForSettled(runId, 5_000))!;
    assert.equal(finished.status, "awaiting_final_review");
    const hostAccess = index === 2 || index === 4;
    for (const stage of ["research", "backend"] as const) {
      assert.equal(prompts.get(runId)?.get(stage)?.includes("隔离能力提示"), !hostAccess);
    }
    assert.doesNotMatch(prompts.get(runId)?.get("frontend") ?? "", /隔离能力提示/);
    const extras = index === 1 || index === 2 ? [extra] : [];
    const store = new WorkflowRunStore(dataDir);
    const persisted = parseYaml(fs.readFileSync(store.getRunFilePath(finished.projectSlug, runId), "utf8")) as WorkflowRunState;
    assert.equal(persisted.options.hostAccess, hostAccess);
    assert.deepEqual(persisted.options.extraAllowedDirectories, extras);

    for (const [stage, turn] of Object.entries(finished.stages)) {
      const room = kernel.getRoom(turn.activeSubRoomId!);
      assert.ok(room?.authState);
      const development = stage === "backend" || stage === "frontend";
      assert.equal(room.authState.preset, development ? (hostAccess ? "full-auto" : "workspace") : "readonly");
      assert.equal(room.authState.capabilities?.external_directory, development && hostAccess ? "allow" : "deny");
      assert.deepEqual(room.authState.allowedDirectories, [
        projectRoot, ...(development || (stage === "review" && hostAccess) ? extras : []),
      ]);
      if (!development) {
        const auth = resolveEffectiveRoomAuth(kernel, createPresetPolicy("workspace"), room.id)!;
        assert.equal(evaluatePolicy(auth.effectivePolicy, {
          source: "harness-pi", toolName: "run_command", title: "run_command", capability: "bash", command: "printf test > blocked",
        }).action, "deny", stage);
        const tools = createNativeSopTools(kernel, room.id, { workflowHost: host });
        assert.equal(tools.some((tool) => tool.name === "run_command" || tool.name === "write_file"), false);
        const read = await tools.find((tool) => tool.name === "read_file")!.execute("read", { path: sample });
        assert.match(JSON.stringify(read.content), /READ_ONLY_EVIDENCE/);
        for (const action of ["start_longtask", "stop_longtask"]) {
          const denied = await executeWorkflowTool(kernel, room.id, { action, stage: "backend" }, host);
          assert.equal(denied.ok, false);
          assert.match(denied.text, /只读/);
        }
        assert.equal((await executeWorkflowTool(kernel, room.id, { action: "status" }, host)).ok, true);
        assert.equal((await executeWorkflowTool(kernel, room.id, { action: "list_longtasks" }, host)).ok, true);
      }
    }
    if (extras.length) {
      const denied = await runner.launchLongTask({
        runId, stage: "backend", command: "printf should-not-run", cwd: path.join(extra, "outside"),
      });
      assert.equal(denied.statusCode, 403);
      const launched = await runner.launchLongTask({
        runId, stage: "backend", command: "pwd", cwd: child, forceDetached: true,
      });
      const lastLaunch = launchAttempts.at(-1)!;
      assert.equal(lastLaunch.cwd, child);
      assert.deepEqual(lastLaunch.access.writableRoots, [projectRoot, extra]);
      assert.equal(lastLaunch.access.controlDirectory, dataDir);
      assert.ok(lastLaunch.access.deniedPaths?.includes("**/.env"));
      assert.equal(lastLaunch.access.hostNative, hostAccess);
      if (hostAccess) {
        assert.equal(lastLaunch.access.preset, "full-auto");
        assert.equal(launched.statusCode, 201);
        const task = launched.task!;
        for (let i = 0; i < 20; i++) {
          await host.listLongTasks(runId);
          if (runner.getRun(runId)?.longTasks?.[0]?.status === "done") break;
          await delay(25);
        }
        assert.equal(runner.getRun(runId)?.longTasks?.[0]?.exitCode, 0);
        assert.ok(fs.readFileSync(task.logPath, "utf8").split("\n").includes(child));
      } else {
        assert.equal(lastLaunch.access.preset, "workspace");
        assert.equal(launched.statusCode, 503);
        assert.equal(runner.getRun(runId)?.longTasks?.length ?? 0, 0);
      }
      const afterTask = parseYaml(fs.readFileSync(store.getRunFilePath(finished.projectSlug, runId), "utf8")) as WorkflowRunState;
      assert.equal(afterTask.longTasks?.[0]?.cwd, hostAccess ? child : undefined);
    }
    if (!extras.length || hostAccess) {
      if (hostAccess) process.env.TEDCUB_LONG_TASK_HOST_NATIVE = "0";
      try {
        const launchResult = await runner.launchLongTask({ runId, stage: "frontend", command: "pwd" });
        assert.equal(launchAttempts.at(-1)?.access.hostNative, false);
        assert.equal(launchResult.statusCode, hostAccess ? 201 : 503);
        assert.equal(launchResult.task?.isolationMode, hostAccess ? "bwrap" : undefined);
      } finally {
        delete process.env.TEDCUB_LONG_TASK_HOST_NATIVE;
      }
    }
    if (index === 1) {
      const backendId = finished.stages.backend.activeSubRoomId!;
      const backendAuth = kernel.getRoom(backendId)!.authState!;
      kernel.updateWorkflowSubRoom(backendId, {
        authState: { ...backendAuth, preset: "full-auto", allowedDirectories: [root] },
      });
      assert.equal((await runner.finalizeRun({
        runId, action: "request_changes", instruction: "Recheck stage permissions",
      })).ok, true);
      const atRepairGate = (await runner.waitForSettled(runId, 5_000))!;
      assert.equal(atRepairGate.status, "waiting_gate");
      assert.equal(atRepairGate.stages.backend.activeSubRoomId, backendId);
      assert.equal(kernel.getRoom(backendId)?.authState?.preset, "workspace");
      assert.deepEqual(kernel.getRoom(backendId)?.authState?.allowedDirectories, [projectRoot, extra]);
      await runner.answerGate({
        runId, gateId: atRepairGate.activeGate!.gateId, choice: "summarize", decidedBy: "human",
      });
      assert.equal((await runner.waitForSettled(runId, 5_000))?.status, "awaiting_final_review");
    }
    assert.equal((await runner.finalizeRun({ runId, action: "mark_done" })).ok, true);
  }

  for (const invalid of [
    "/", os.homedir(), "/etc", path.join(os.homedir(), ".ssh"), path.join(os.homedir(), ".tedcub"),
    symlink, path.join(root, "missing"), path.join(child, ".env"), "relative", path.join(extra, "outside"),
  ]) {
    await assert.rejects(runner.startRun({ ...input, extraAllowedDirectories: [invalid] }), /extraAllowedDirectories/);
  }
});

test("host-native path policy allows only the owning worktree inside the Tedcub home", async (t) => {
  const root = fs.realpathSync(makeTempDir("tedcub-wf-host-worktree-"));
  const home = fs.mkdirSync(path.join(root, "home"), { recursive: true })!;
  t.mock.method(os, "homedir", () => home);
  const projectRoot = path.join(root, "project");
  const dataDir = path.join(root, "state");
  const kernel = makeKernel(dataDir);
  const projectRoomId = kernel.createRoom({ name: "Host worktree", kind: "direct" }).id;
  const launch = t.mock.fn<typeof launchWorkflowLongTask>(async (input) => ({
    taskId: "host-worktree", runId: input.runId, stage: input.stage, command: input.command, cwd: input.cwd,
    logPath: path.join(input.runDir, "fixture.log"), metaPath: path.join(input.runDir, "fixture.json"),
    launchMode: "detached", isolationMode: "host-native", status: "done", ownedByRun: true, startedAt: new Date().toISOString(),
  }));
  const runner = new WorkflowRunner({
    kernel, dataDir, hubLessonsDir: null, launchLongTask: launch,
    executeTurn: async () => ({ ok: true, text: "fixture" }),
  });
  t.after(() => {
    runner.dispose();
    kernel.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await initSandboxGitRepo(projectRoot);
  const noSkills = { required: [], available: [] };
  const { runId } = await runner.startRun({
    projectRoomId, projectRoot, hostAccess: true, useWorktree: true, gateMode: "human", task: "Test scoped host worktrees",
    skillMode: "replace", skills: { research: noSkills, backend: noSkills, frontend: noSkills, review: noSkills, summary: noSkills },
  });
  const run = await runner.waitForSettled(runId, 5_000);
  const backend = run?.worktrees.backend?.path;
  const frontend = run?.worktrees.frontend?.path;
  assert.ok(backend && frontend);
  assert.ok(backend.startsWith(path.join(home, ".tedcub", "worktrees") + path.sep));
  const start = (command: string, args: string[] = []) => runner.launchLongTask({ runId, stage: "backend", command, args });
  assert.equal((await start("ls", [path.join(backend, "backend")])).statusCode, 201);
  fs.symlinkSync(frontend, path.join(backend, "other-stage"));
  assert.equal((await start("ls", [frontend])).statusCode, 403);
  assert.equal((await start("touch other-stage/would-be-new")).statusCode, 403);
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(launch.mock.calls[0]?.arguments[0].access.hostNative, true);
});

const hostEvidenceFinding = {
  severity: "P1",
  owner: "backend",
  category: "environment_blocker",
  introducedInRound: false,
  location: "evidence/report.md:1；results/gpu.json:3",
  problem: "缺少 GPU 宿主机验收回执",
  suggestion: "补充宿主机验收回执",
} as const;

async function startHostVerificationScenario(
  t: import("node:test").TestContext,
  options: {
    mixed?: "code" | "nitpick";
    useWorktree?: boolean;
    maxRounds?: number;
    maxBotAutoHostReReviews?: number;
    hostFindingOwner?: "backend" | "frontend";
    reviewLocations?: [string, string];
    reviewProblems?: [string, ...string[]];
    task?: string;
    constraints?: string;
    hostAccess?: boolean;
  } = {},
) {
  const root = makeTempDir("tedcub-host-verification-");
  const repo = path.join(root, "repo");
  // A project-root run still needs Git evidence for Bot signoff.
  await initSandboxGitRepo(repo);
  const dataDir = path.join(root, "data");
  const kernel = makeKernel(dataDir);
  const room = kernel.createRoom({ name: "Host evidence", kind: "direct" });
  const calls: Array<{ stage: WorkflowStageId; prompt: string }> = [];
  const wakes: string[] = [];
  let reviewCount = 0;
  const deps: WorkflowRunnerDeps = {
    kernel,
    dataDir,
    worktreeBaseDir: path.join(root, "worktrees"),
    getEnabledModes: () => new Set(["openai-compatible", "gemini-cli", "codex-cli", "claude-cli"]),
    wakeProjectBotForGate: ({ prompt }) => { wakes.push(prompt); },
    executeTurn: async ({ stage, prompt }) => {
      calls.push({ stage, prompt });
      if (stage !== "review") return { ok: true, text: `Completed ${stage}` };
      reviewCount++;
      const locations = options.reviewLocations ?? [hostEvidenceFinding.location, "results/gpu.json:5, evidence/report.md:7"];
      const findings = [
        {
          ...hostEvidenceFinding,
          owner: options.hostFindingOwner ?? "backend",
          location: locations[(reviewCount - 1) % 2],
          problem: options.reviewProblems?.[reviewCount - 1] ?? options.reviewProblems?.at(-1) ?? hostEvidenceFinding.problem,
        },
        { severity: "P2", owner: "frontend", problem: "Improve label", location: "ui.ts:1", suggestion: "Rename" },
        ...(options.mixed && reviewCount === 1
          ? [options.mixed === "nitpick"
            ? { severity: "P1", owner: "backend", category: "edge_case_nitpick", introducedInRound: false,
                problem: "Clarify diagnostic label", location: "backend/math.js:1", suggestion: "Clarify the label" }
            : { severity: "P1", owner: "backend", problem: "Wrong sum", location: "backend/math.js:1", suggestion: "Correct the arithmetic" }]
          : []),
      ];
      return {
        ok: true,
        text: `\`\`\`json:workflow-review\n${JSON.stringify({
          verdict: "CHANGES_REQUESTED", summary: "Evidence pending", contractCheck: "OK", findings, requiredChecks: [],
        })}\n\`\`\``,
      };
    },
  };
  const runner = new WorkflowRunner(deps);
  t.after(() => {
    runner.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const run = await runner.startRun({
    projectRoomId: room.id,
    projectRoot: repo,
    task: options.task ?? "Validate GPU capability with nvidia-smi",
    constraints: options.constraints,
    hostAccess: options.hostAccess,
    skipFrontend: true,
    useWorktree: options.useWorktree ?? false,
    maxRounds: options.maxRounds ?? 5,
    ...(options.maxBotAutoHostReReviews === undefined ? {} : { maxBotAutoHostReReviews: options.maxBotAutoHostReReviews }),
  });
  const settled = async (on = runner) => {
    const state = await on.waitForSettled(run.runId, 4000);
    assert.ok(state?.activeGate, `Expected gate, got ${JSON.stringify(state?.pauseReason)}`);
    return state;
  };
  return { runner, deps, calls, repo, runId: run.runId, settled, wakes };
}

test("host evidence gate directly re-reviews and offers autonomous closure at the soft quota", async (t) => {
  const { runner, deps, calls, runId, settled } = await startHostVerificationScenario(t, { hostFindingOwner: "frontend", maxBotAutoHostReReviews: 3 });
  let state = await settled();
  assert.equal(state.activeGate?.gateKind, "host_verification");
  assert.equal(state.activeGate?.blockingCount, 1);
  assert.equal(state.autoRoundsUsed, 0);
  assert.equal(state.extraBotAutoRepairsUsed, 0);
  assert.equal(state.activeGate?.allowedChoices.includes("fix-all"), false);
  assert.equal(state.activeGate?.allowedChoices.includes("instruct-frontend"), false);
  for (const stage of ["research", "backend"]) {
    assert.match(calls.find((entry) => entry.stage === stage)!.prompt, /隔离能力提示/);
  }
  assert.match(calls.find((entry) => entry.stage === "review")!.prompt, /introducedInRound/);

  const reloaded = new WorkflowRunner(deps);
  t.after(() => reloaded.dispose());
  assert.deepEqual(reloaded.getRun(runId)?.activeGate, state.activeGate);
  const firstGateId = state.activeGate!.gateId;
  const decide = (choice: "re-review" | "fix-all", reason?: string, decidedBy: "human" | "project-bot" = "human") =>
    reloaded.answerGate({ runId, gateId: state.activeGate!.gateId, choice, reason, decidedBy });

  assert.equal((await decide("fix-all")).statusCode, 400);
  assert.equal((await decide("re-review", "  ", "project-bot")).statusCode, 400);
  assert.equal((await decide("re-review")).statusCode, 400);
  assert.equal(reloaded.getRun(runId)?.currentRound, 0);
  assert.equal(reloaded.getRun(runId)?.gateDecisions.length, 0);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const reason = `gpu-receipt-${attempt}.md with verified output`;
    const replies = await Promise.all([
      decide("re-review", `  ${reason}  `, "project-bot"),
      decide("re-review", reason, "project-bot"),
    ]);
    assert.deepEqual(replies.map((reply) => reply.statusCode), [200, 409]);
    assert.equal(replies[0].run?.currentStage, "review");
    state = await settled(reloaded);
    assert.equal(state.operationalCounters?.botAutoHostReReviewsUsed, attempt);
    assert.equal(state.gateDecisions.at(-1)?.reason, reason);
    const prompt = calls.filter((entry) => entry.stage === "review").at(-1)!.prompt;
    assert.ok(prompt.includes(reason));
    if (attempt > 1) assert.ok(!prompt.includes(`gpu-receipt-${attempt - 1}.md`));
    assert.equal(state.activeGate?.humanOnly, false);
    assert.equal(state.activeGate?.authority?.botAutoHostReReviewsRemaining, 3 - attempt);
    assert.equal(state.activeGate?.evolution, undefined);
  }
  assert.equal((await reloaded.answerGate({ runId, gateId: firstGateId, choice: "re-review", reason: "stale", decidedBy: "human" })).statusCode, 409);
  assert.deepEqual(state.activeGate?.authority?.allowedBotChoices, ["summarize", "stop", "escalate"]);
  assert.equal((await decide("re-review", "Another receipt", "project-bot")).statusCode, 409);
  state = await settled(reloaded);
  assert.equal((await decide("re-review", "Human receipt")).statusCode, 200);
  state = await settled(reloaded);
  assert.equal(state.operationalCounters?.botAutoHostReReviewsUsed, 3);
  assert.equal(state.autoRoundsUsed, 0);
  assert.equal(state.extraBotAutoRepairsUsed, 0);
  assert.equal(calls.filter((entry) => entry.stage === "review").length, 5);
  assert.equal(calls.filter((entry) => entry.stage === "backend").length, 1);
  assert.equal((await reloaded.answerGate({
    runId, gateId: state.activeGate!.gateId, choice: "summarize", decidedBy: "human",
  })).statusCode, 200);
  assert.equal((await reloaded.waitForSettled(runId, 4000))?.status, "awaiting_final_review");
});

test("mixed review only repairs the legacy code blocker and honors zero bot review quota", async (t) => {
  const { calls, settled, runner, runId } = await startHostVerificationScenario(t, { mixed: "code", maxBotAutoHostReReviews: 0 });
  const state = await settled();
  assert.equal(state.activeGate?.gateKind, "host_verification");
  assert.equal(state.activeGate?.humanOnly, false);
  assert.deepEqual(state.activeGate?.authority?.allowedBotChoices, ["summarize", "stop", "escalate"]);
  const repairs = calls.filter((entry) => entry.stage === "backend");
  assert.equal(repairs.length, 2);
  assert.match(repairs[1].prompt, /Wrong sum/);
  assert.doesNotMatch(repairs[1].prompt, /缺少 GPU 宿主机验收回执/);

  const answer = (gateId: string) => runner.answerGate({
    runId, gateId, choice: "instruct-backend", reason: "Check implementation", decidedBy: "human",
  });
  assert.equal((await answer(state.activeGate!.gateId)).statusCode, 200);
  const next = await settled();
  assert.equal((await answer(next.activeGate!.gateId)).statusCode, 409);
});

for (const [direction, locations] of [
  ["2 to 1", [hostEvidenceFinding.location, "results/gpu.json:5"]],
  ["1 to 2", ["results/gpu.json:5", hostEvidenceFinding.location]],
] satisfies Array<[string, [string, string]]>) {
  test(`host verification blocks unchanged directed repair when paths change from ${direction}`, async (t) => {
    const { runner, runId, calls, settled } = await startHostVerificationScenario(t, {
      useWorktree: true, reviewLocations: locations,
    });
    const answer = (gateId: string, reason: string) => runner.answerGate({
      runId, gateId, choice: "instruct-backend", reason, decidedBy: "human",
    });
    const initial = await settled();
    assert.equal((await answer(initial.activeGate!.gateId, "Inspect diagnostic output")).statusCode, 200);
    const previous = await settled();
    assert.ok(previous.gateDecisions.at(-1)?.hostVerificationRepair?.workspaceFingerprint);
    assert.equal(calls.filter((entry) => entry.stage === "backend").length, 2);

    assert.equal((await answer(previous.activeGate!.gateId, "Check the cited file again")).statusCode, 409);
    const unchanged = runner.getRun(runId)!;
    assert.equal(unchanged.status, "waiting_gate");
    assert.equal(unchanged.currentRound, previous.currentRound);
    assert.deepEqual(unchanged.activeGate, previous.activeGate);
    assert.deepEqual(unchanged.gateDecisions, previous.gateDecisions);
    assert.equal(calls.filter((entry) => entry.stage === "backend").length, 2);
  });
}

test("mixed environment and nitpick blockers keep the evidence pending in the gate and bot wake", async (t) => {
  const { runner, runId, calls, settled, wakes } = await startHostVerificationScenario(t, {
    mixed: "nitpick", maxRounds: 0,
  });
  const state = await settled();
  const gate = state.activeGate!;
  assert.equal(state.reviews.at(-1)?.blockingCount, 2);
  assert.equal(gate.gateKind, "review");
  assert.equal(gate.blockingCount, 2);
  assert.deepEqual(gate.evolution?.blockingCountsByRound, [1]);
  assert.equal(gate.evolution?.allCurrentBlockersAreNitpick, false);
  assert.equal(gate.recommendedChoice, "fix-all");
  assert.equal(gate.authority?.recommendedAction, "fix-all");
  assert.ok(gate.authority?.allowedBotChoices?.includes("fix-all"));
  assert.match(gate.summary, /仍有 1 项环境阻断待补齐宿主机或外部验证证据/);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /仍有 1 项环境阻断待补齐宿主机或外部验证证据/);
  assert.match(wakes[0], /推荐动作：fix-all/);
  assert.doesNotMatch(wakes[0], /核心流程.*已通|剩余均为边角挑刺/);

  assert.equal((await runner.answerGate({
    runId, gateId: gate.gateId, choice: "fix-all", decidedBy: "project-bot",
  })).statusCode, 200);
  const afterRepair = await settled();
  assert.equal(afterRepair.activeGate?.gateKind, "host_verification");
  const repairs = calls.filter((entry) => entry.stage === "backend");
  assert.equal(repairs.length, 2);
  assert.match(repairs[1].prompt, /Clarify diagnostic label/);
  assert.doesNotMatch(repairs[1].prompt, /缺少 GPU 宿主机验收回执/);
});

for (const [initialResource, nextResource, sameResource] of [
  ["GPU", "CPU", "cpu"],
  ["GPU 0", "GPU 1", "GPU #1"],
  ["/dev/nvidia0", "/dev/nvidia1", "GPU 1"],
  ["inference.service", "database.service", "database.service"],
  ["http://localhost:4180/health", "http://127.0.0.1:4181/health", "http://[::1]:4181/ready"],
  ["[::1]:4180", "127.0.0.1:4181", "localhost:4181"],
]) {
  test(`host verification permits a new resource (${initialResource} to ${nextResource}) and blocks a repeat`, async (t) => {
    const { runner, runId, calls, settled } = await startHostVerificationScenario(t, {
      useWorktree: true,
      reviewLocations: ["evidence/report.md:1", "evidence/report.md:1"],
      reviewProblems: [
        `The host validation receipt is missing from the deployment evidence folder for ${initialResource}.`,
        `The host validation receipt is missing from the deployment evidence folder for ${nextResource}.`,
        `The host validation receipt is still missing from the deployment evidence folder for ${sameResource}.`,
      ],
    });
    const answer = (state: WorkflowRunState) => runner.answerGate({
      runId, gateId: state.activeGate!.gateId, choice: "instruct-backend", reason: "Check the host validation receipt", decidedBy: "human",
    });
    assert.equal((await answer(await settled())).statusCode, 200);
    const newResourceGate = await settled();
    const repair = await answer(newResourceGate);
    assert.equal(repair.statusCode, 200);
    const repeat = await settled();
    assert.equal(repeat.currentRound, newResourceGate.currentRound + 1);
    assert.equal(repeat.gateDecisions[0].hostVerificationRepair?.workspaceFingerprint,
      repeat.gateDecisions[1].hostVerificationRepair?.workspaceFingerprint);
    assert.ok(repeat.gateDecisions[0].hostVerificationRepair?.workspaceFingerprint);
    assert.equal((await answer(repeat)).statusCode, 409);
    assert.equal(runner.getRun(runId)?.currentRound, repeat.currentRound);
    assert.deepEqual(runner.getRun(runId)?.activeGate, repeat.activeGate);
    assert.equal(calls.filter((entry) => entry.stage === "backend").length, 3);
  });
}

test("first research and backend prompts flag host port requirements only in isolation", async (t) => {
  const cases = [
    { task: "Verify deployment", constraints: "检查宿主机上的 TCP 端口 3187", hint: true },
    { task: "实测回环端口 4280 上的服务", hint: true },
    { task: "Check host port 5260", hint: true },
    { task: "Check http://localhost:4180/ready", hint: true },
    { task: "Check 127.0.0.1:4181", hint: true },
    { task: "Check http://[::1]:4182/health", hint: true },
    { task: "Validate service 18300", hint: true },
    { task: "Check the external callback port 4173", constraints: "Use https://api.example.test:4173", hint: false },
    { task: "Verify deployment", constraints: "本地更新文档并核对版本号 4173", hint: false },
    { task: "Check localhost:4180 and the local port 4173", hostAccess: true, hint: false },
  ];
  for (const { hint, ...input } of cases) {
    await t.test(input.task, async (scenario) => {
      const { calls, settled } = await startHostVerificationScenario(scenario, input);
      await settled();
      for (const stage of ["research", "backend"] as const) {
        const prompt = calls.find((entry) => entry.stage === stage)?.prompt;
        assert.ok(prompt, `${stage} was not called`);
        assert.equal(prompt.includes("隔离能力提示"), hint, stage);
      }
    });
  }
});

test("same host evidence can be targeted again after actual worktree content changes", async (t) => {
  const { runner, runId, settled } = await startHostVerificationScenario(t, { useWorktree: true });
  const answer = (gateId: string) => runner.answerGate({
    runId, gateId, choice: "instruct-backend", reason: "Review a narrow implementation concern", decidedBy: "human",
  });
  const initial = await settled();
  const dir = initial.worktrees.backend!.path;
  const untrackedSource = path.join(dir, "backend", "new-module.js");
  const source = `// ${"a".repeat(12_000)}\nexport const candidate = 1;\n`;
  fs.writeFileSync(untrackedSource, source);
  assert.equal((await answer(initial.activeGate!.gateId)).statusCode, 200);
  const afterRepair = await settled();
  assert.equal((await answer(afterRepair.activeGate!.gateId)).statusCode, 409);
  assert.equal((await runner.answerGate({
    runId, gateId: afterRepair.activeGate!.gateId, choice: "re-review",
    reason: "Check whether the available receipts satisfy the requirements", decidedBy: "human",
  })).statusCode, 200);
  const next = await settled();
  assert.equal((await answer(next.activeGate!.gateId)).statusCode, 409);
  fs.writeFileSync(untrackedSource, source.replace("candidate = 1", "candidate = 2"));
  const replies = await Promise.all([answer(next.activeGate!.gateId), answer(next.activeGate!.gateId)]);
  assert.deepEqual(replies.map((reply) => reply.statusCode).sort(), [200, 409]);
  await settled();
});

test("an interrupted host re-review resumes with its persisted evidence and retains it on candidate handoff", async (t) => {
  const { runner, deps, calls, runId, settled } = await startHostVerificationScenario(t);
  const original = await settled();
  const executeTurn = deps.executeTurn!;
  const evidence = "evidence/restart-gpu.md: both devices verified";
  let interrupted: WorkflowRunState | undefined;
  let injectFailure = false;

  const progressing = new WorkflowRunner({
    ...deps,
    executeTurn: async (req) => {
      if (req.stage === "review") {
        interrupted = new WorkflowRunStore(deps.dataDir).loadRun(original.projectSlug, runId) ?? undefined;
      }
      return executeTurn(req);
    },
  });
  t.after(() => progressing.dispose());
  assert.equal((await progressing.answerGate({
    runId, gateId: original.activeGate!.gateId, choice: "re-review", reason: evidence, decidedBy: "project-bot",
  })).statusCode, 200);
  await settled(progressing);
  progressing.dispose();
  runner.dispose();
  assert.equal(interrupted?.status, "running");
  assert.equal(interrupted?.currentStage, "review");
  assert.equal(interrupted?.operationalCounters?.botAutoHostReReviewsUsed, 1);
  assert.ok(interrupted);
  // Restore the exact persisted state captured during the review turn to simulate a process exit.
  new WorkflowRunStore(deps.dataDir).saveRun(interrupted);
  const resumedPrompts: string[] = [];
  const resumed = new WorkflowRunner({
    ...deps,
    executeTurn: async (req) => {
      assert.equal(req.stage, "review");
      assert.equal(req.authPreset, "readonly");
      resumedPrompts.push(req.prompt);
      if (!injectFailure) {
        injectFailure = true;
        return { ok: false, text: "", error: "429 quota exhausted" };
      }
      return executeTurn(req);
    },
  });
  t.after(() => resumed.dispose());
  assert.equal(resumed.getRun(runId)?.status, "paused");
  assert.equal((await resumed.resumeRun(runId)).statusCode, 200);
  const afterResume = await settled(resumed);
  assert.equal(afterResume.activeGate?.gateKind, "host_verification");
  assert.equal(afterResume.currentRound, 1);
  assert.equal(afterResume.operationalCounters?.botAutoHostReReviewsUsed, 1);
  assert.equal(resumedPrompts.length, 2);
  assert.ok(resumedPrompts.every((prompt) => prompt.includes(evidence)));
  assert.equal(calls.filter((entry) => entry.stage === "backend").length, 1);
});

test("only the owning project bot can submit a host verification gate decision through the tool", async (t) => {
  const { runner, deps, runId, settled } = await startHostVerificationScenario(t);
  const state = await settled();
  const otherRoom = deps.kernel.createRoom({ name: "Different project", kind: "direct" });
  const decide = (roomId: string) => executeWorkflowTool(deps.kernel, roomId, {
    action: "answer_gate",
    runId,
    gateId: state.activeGate!.gateId,
    choice: "re-review",
    reason: "evidence/host.md",
    decidedBy: "human",
  }, runner.createToolHost());
  assert.equal((await decide(otherRoom.id)).ok, false);
  assert.equal((await decide(state.stages.backend.activeSubRoomId!)).ok, false);
  assert.equal((await decide(state.projectRoomId)).ok, true);
  const next = await settled();
  assert.equal(next.gateDecisions.at(-1)?.decidedBy, "project-bot");
  assert.equal(next.operationalCounters?.botAutoHostReReviewsUsed, 1);
});
