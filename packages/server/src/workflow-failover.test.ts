import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { executeWorkflowTool, runExternalCliTurn } from "@chat-sop/harness-pi";
import { SopKernel, type WorkflowModelCandidate, type WorkflowRunState, type WorkflowStageAttempt } from "@chat-sop/sop-kernel";
import { classifyWorkflowTurnFailure } from "./workflow-diagnostics.js";
import type { cleanupOwnedLongTasks, launchWorkflowLongTask } from "./workflow-longtask.js";
import { buildDefaultWorkflowProfilesFile, resolveWorkflowProfilesPath } from "./workflow-profiles.js";
import { WorkflowRunner } from "./workflow-runner.js";
import { WorkflowRunStore } from "./workflow-store.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeKernel(dataDir: string): SopKernel {
  return new SopKernel({
    dataDir,
    rolloverSoftTokenLimit: 12_000,
    rolloverWindowTurns: 6,
  });
}

function makePassReviewText(summary = "审阅通过"): string {
  return [
    "已完成只读审阅。",
    "```json:workflow-review",
    JSON.stringify({
      verdict: "PASS",
      summary,
      contractCheck: "ok",
      findings: [],
      requiredChecks: ["typecheck"],
    }),
    "```",
  ].join("\n");
}

test("full versioned research contracts reach developers and reviewers across repairs and restart", async (t) => {
  const dataDir = makeTempDir("tedcub-wf-contract-data-");
  const projectRoot = makeTempDir("tedcub-wf-contract-project-");
  let kernel = makeKernel(dataDir);
  const parent = kernel.createRoom({ name: "Project bot", kind: "direct" });
  const original = `契约 A\n${"接口定义\n".repeat(150)}首次契约唯一验收条款`;
  const revised = `契约 B\n${"更新字段\n".repeat(150)}修订契约唯一验收条款`;
  let researchCount = 0;
  let interruptedRepair: WorkflowRunState | undefined;
  const store = new WorkflowRunStore(dataDir);
  const turns: { stage: string; prompt: string }[] = [];
  const makeRunner = () => new WorkflowRunner({
    kernel, dataDir, hubLessonsDir: null,
    executeTurn: async ({ runId, stage, prompt }) => {
      turns.push({ stage, prompt });
      if (stage === "research") return { ok: true, text: ++researchCount === 1 ? original : revised };
      if (stage === "backend" && researchCount === 2 && !interruptedRepair) {
        const state = runner.getRun(runId)!;
        interruptedRepair = store.loadRun(state.projectSlug, runId) ?? undefined;
      }
      return { ok: true, text: stage === "review" ? makePassReviewText() : `${stage} completed` };
    },
  });
  let runner = makeRunner();
  t.after(() => {
    runner.dispose();
    kernel.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });
  const { runId } = await runner.startRun({
    projectRoomId: parent.id, projectRoot, task: "Keep the full contract",
    useWorktree: false, gateMode: "human",
  });
  const atGate = async () => {
    const state = await runner.waitForSettled(runId, 5_000);
    assert.equal(state?.status, "waiting_gate");
    assert.ok(state.activeGate);
    return state;
  };
  const checkPrompts = (stages: string[], body: string) => {
    assert.deepEqual(turns.map(({ stage }) => stage), stages);
    for (const { stage, prompt } of turns) assert.ok(prompt.includes(body), `${stage} lost the full contract`);
    turns.length = 0;
  };
  const answer = async (choice: "fix-all" | "instruct-contract") => {
    const state = await atGate();
    const result = await runner.answerGate({
      runId, gateId: state.activeGate!.gateId, choice, reason: "检查契约传递", decidedBy: "human",
    });
    assert.equal(result.ok, true, result.message);
    return await atGate();
  };
  const restart = () => {
    runner.dispose();
    kernel.dispose();
    kernel = makeKernel(dataDir);
    runner = makeRunner();
  };

  const first = await atGate();
  assert.equal(first.stages.research.contractVersion, 1);
  assert.ok(first.stages.research.latestOutputExcerpt!.length <= 601);
  assert.ok(!first.stages.research.latestOutputExcerpt!.includes("首次契约唯一验收条款"));
  turns.shift();
  checkPrompts(["backend", "frontend", "review"], original);
  restart();
  assert.equal(runner.getRun(runId)?.stages.research.contractText, original);
  await answer("fix-all");
  checkPrompts(["backend", "frontend", "review"], original);
  const second = await answer("instruct-contract");
  assert.equal(second.stages.research.contractVersion, 2);
  const revision = turns.shift();
  assert.equal(revision?.stage, "research");
  assert.ok(revision.prompt.includes(original));
  checkPrompts(["backend", "frontend", "review"], revised);
  restart();
  assert.equal(runner.getRun(runId)?.stages.research.contractText, revised);
  await answer("fix-all");
  checkPrompts(["backend", "frontend", "review"], revised);
  assert.equal(researchCount, 2);

  assert.ok(interruptedRepair);
  assert.equal(interruptedRepair.stages.research.contractText, revised);
  assert.equal(interruptedRepair.stages.frontend.status, "awaiting_repair");
  store.saveRun(interruptedRepair);
  restart();
  assert.equal(runner.getRun(runId)?.status, "paused");
  const resumed = await runner.resumeRun(runId);
  assert.equal(resumed.ok, true, resumed.message);
  await atGate();
  checkPrompts(["backend", "frontend", "review"], revised);
  assert.equal(researchCount, 2);
});

test("stale development rooms cannot start or stop long tasks", async (t) => {
  const dataDir = makeTempDir("tedcub-wf-stale-data-");
  const projectDir = makeTempDir("tedcub-wf-stale-project-");
  const kernel = makeKernel(dataDir);
  const parent = kernel.createRoom({ name: "Project bot", kind: "direct" });
  const launch = t.mock.fn<typeof launchWorkflowLongTask>(async (req) => ({
    taskId: "backend-task",
    runId: req.runId,
    stage: req.stage,
    command: req.command,
    cwd: req.cwd,
    launchMode: "detached",
    logPath: path.join(req.runDir, "test.log"),
    metaPath: path.join(req.runDir, "test.json"),
    status: "running",
    ownedByRun: false,
    startedAt: new Date().toISOString(),
  }));
  const runner = new WorkflowRunner({
    kernel, dataDir, hubLessonsDir: null, launchLongTask: launch,
    executeTurn: async ({ stage, candidate }) => {
      if (stage === "backend" && candidate.mode === "codex-cli") {
        return { ok: false, text: "", error: "Permission denied" };
      }
      return { ok: true, text: stage === "review" ? makePassReviewText() : `${stage} completed` };
    },
  });
  t.after(() => {
    runner.dispose();
    kernel.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
  const stop = t.mock.method(runner, "stopSingleLongTask", async () => ({
    ok: true, statusCode: 200, message: "Stopped by test executor",
  }));
  const { runId } = await runner.startRun({
    projectRoomId: parent.id, projectRoot: projectDir, task: "Test stale callers",
    useWorktree: false, skipFrontend: true, gateMode: "human",
  });
  const run = await runner.waitForSettled(runId, 10_000);
  assert.equal(run?.status, "waiting_gate");
  const active = run?.stages.backend.activeSubRoomId;
  const superseded = run?.stages.backend.supersededSubRoomIds[0];
  assert.ok(active && superseded);
  const host = runner.createToolHost();
  const startTask = (roomId: string) => executeWorkflowTool(kernel, roomId, {
    action: "start_longtask", runId, stage: "backend", command: "printf fixture",
  }, host);
  const stopTask = (roomId: string) => executeWorkflowTool(kernel, roomId, {
    action: "stop_longtask", runId, taskId: "backend-task",
  }, host);

  assert.equal((await startTask(active)).ok, true);
  assert.equal((await stopTask(active)).ok, true);
  assert.equal((await stopTask(parent.id)).ok, true);
  const tasks = runner.getRun(runId)?.longTasks;
  assert.equal(tasks?.length, 1);
  launch.mock.resetCalls();
  stop.mock.resetCalls();
  const assertDenied = async (roomId: string) => {
    for (const action of [startTask, stopTask]) {
      const response = await action(roomId);
      assert.equal(response.ok, false);
      assert.match(response.text, /无权/);
    }
    assert.equal(launch.mock.callCount(), 0);
    assert.equal(stop.mock.callCount(), 0);
    assert.deepEqual(runner.getRun(runId)?.longTasks, tasks);
  };

  await t.test("superseded room", async () => {
    assert.equal(kernel.getRoom(superseded)?.workflowMeta?.status, "superseded");
    await assertDenied(superseded);
  });
  await t.test("old room with active metadata", async () => {
    kernel.updateWorkflowSubRoom(superseded, { workflowMeta: { status: "active" } });
    await assertDenied(superseded);
  });
  await t.test("archived room in a live run", async () => {
    kernel.updateWorkflowSubRoom(active, { archived: true });
    await assertDenied(active);
    kernel.updateWorkflowSubRoom(active, { archived: false });
  });
  await t.test("active room in a stopped run", async () => {
    assert.equal((await runner.stopRun(runId)).run?.status, "stopped");
    assert.equal(Boolean(kernel.getRoom(active)?.archived), false);
    assert.equal(kernel.getRoom(active)?.workflowMeta?.status, "active");
    await assertDenied(active);
  });
});

test("direct and gate stop cancel and drain in-flight long-task launches", async (t) => {
  const scenarios = [
    { name: "direct stop", viaGate: false, retry: false },
    { name: "gate stop", viaGate: true, retry: false },
    { name: "failed cleanup is recorded and retried", viaGate: false, retry: true },
  ];
  for (const { name, viaGate, retry } of scenarios) {
    await t.test(name, async (sub) => {
      const dataDir = makeTempDir("tedcub-wf-stop-data-");
      const projectRoot = makeTempDir("tedcub-wf-stop-project-");
      const kernel = makeKernel(dataDir);
      const parent = kernel.createRoom({ name: "Project bot", kind: "direct" });
      let releaseLaunch!: () => void;
      const launchBarrier = new Promise<void>((resolve) => { releaseLaunch = resolve; });
      let releaseCleanup!: () => void;
      const cleanupBarrier = new Promise<void>((resolve) => { releaseCleanup = resolve; });
      const launchLongTask = sub.mock.fn<typeof launchWorkflowLongTask>(async (req) => {
        await launchBarrier;
        // Simulate a worker already created just as cancellation arrived.
        return {
          taskId: "late-task", runId: req.runId, stage: req.stage, command: req.command,
          cwd: req.cwd, logPath: path.join(req.runDir, "fixture.log"),
          metaPath: path.join(req.runDir, "fixture.json"), launchMode: "detached",
          status: "running", ownedByRun: true, startedAt: new Date().toISOString(),
        };
      });
      const cleanupLongTasks = sub.mock.fn<typeof cleanupOwnedLongTasks>(async (tasks) => {
        await cleanupBarrier;
        if (retry && cleanupLongTasks.mock.callCount() < 3) {
          return { tasks, cleanedTaskIds: [], skippedExternalTaskIds: [], warnings: ["Fixture task still running"] };
        }
        return {
          tasks: tasks.map((task) => ({ ...task, status: "stopped" })),
          cleanedTaskIds: tasks.map((task) => task.taskId), skippedExternalTaskIds: [], warnings: [],
        };
      });
      const runner = new WorkflowRunner({
        kernel, dataDir, hubLessonsDir: null, launchLongTask, cleanupLongTasks,
        executeTurn: async ({ stage }) => ({
          ok: true, text: stage === "review" ? makePassReviewText() : `${stage} completed`,
        }),
      });
      sub.after(() => {
        releaseLaunch();
        releaseCleanup();
        runner.dispose();
        kernel.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(projectRoot, { recursive: true, force: true });
      });
      const { runId } = await runner.startRun({
        projectRoomId: parent.id, projectRoot, task: "Test stop while launching",
        useWorktree: false, skipFrontend: true, gateMode: "human", hostAccess: true,
      });
      const run = await runner.waitForSettled(runId, 5_000);
      assert.ok(run?.activeGate);
      const roomId = run.stages.backend.activeSubRoomId;
      assert.ok(roomId);
      const host = runner.createToolHost();
      const requestLaunch = (callerRoomId: string) => executeWorkflowTool(kernel, callerRoomId, {
        action: "start_longtask", runId, stage: "backend", command: "printf fixture",
      }, host);
      const launch = requestLaunch(roomId);
      await tick();
      assert.equal(launchLongTask.mock.callCount(), 1);
      const signal = launchLongTask.mock.calls[0]?.arguments[0].signal;
      let stopFinished = false;
      const stop = (viaGate
        ? runner.answerGate({ runId, gateId: run.activeGate.gateId, choice: "stop", decidedBy: "human" })
        : runner.stopRun(runId))
        .then((response) => {
          stopFinished = true;
          return response;
        });
      await tick();
      const stoppedBeforeLaunch = stopFinished;
      const duplicateStop = runner.stopRun(runId);
      const lateRequests = [requestLaunch(roomId), requestLaunch(parent.id)];
      releaseLaunch();
      await tick();
      const stoppedBeforeCleanup = stopFinished;
      const cleanupCalls = cleanupLongTasks.mock.calls.map((call) => call.arguments[0].map((task) => task.taskId));
      releaseCleanup();
      const [startResult, stopResult, repeatedStop, ...lateResults] = await Promise.all([
        launch, stop, duplicateStop, ...lateRequests,
      ]);
      assert.equal(stoppedBeforeLaunch, false, "stop returned before the pending launch settled");
      assert.equal(stoppedBeforeCleanup, false, "stop returned before the late task was cleaned");
      assert.equal(signal?.aborted, true);
      assert.equal(startResult.ok, false);
      assert.ok(lateResults.every((result) => !result.ok));
      assert.equal(launchLongTask.mock.callCount(), 1);
      assert.deepEqual(cleanupCalls, [["late-task"]]);
      assert.equal(stopResult.run?.status, "stopped");
      assert.equal(stopResult.statusCode, retry ? 503 : 200);
      assert.equal(repeatedStop.statusCode, stopResult.statusCode);
      assert.equal((await requestLaunch(parent.id)).ok, false);
      const store = new WorkflowRunStore(dataDir);
      if (retry) {
        assert.equal(store.loadRun(run.projectSlug, runId)?.longTasks?.[0]?.status, "running");
        assert.equal((await runner.stopRun(runId)).ok, true);
        assert.equal(cleanupLongTasks.mock.callCount(), 3);
      }
      const stored = store.loadRun(run.projectSlug, runId);
      assert.equal(stored?.status, "stopped");
      assert.ok(!stored?.longTasks?.some((task) => task.ownedByRun && task.status === "running"));
      if (viaGate) assert.equal(stored?.gateDecisions.at(-1)?.choice, "stop");
    });
  }
});

test("OpenCode is skipped for every read-only stage as an override or fallback", async (t) => {
  const stages = ["research", "review", "summary"] as const;
  const unsafe = { mode: "opencode-cli", model: "unsafe" };
  const unavailable = { mode: "openai-compatible", model: "unavailable" };
  const safe = { mode: "openai-compatible", model: "safe" };
  for (const explicitOverride of [true, false]) {
    await t.test(explicitOverride ? "explicit override" : "configured fallback", async (sub) => {
      const dataDir = makeTempDir("tedcub-wf-readonly-cli-");
      const projectDir = makeTempDir("tedcub-wf-readonly-project-");
      const kernel = makeKernel(dataDir);
      const parent = kernel.createRoom({ name: "Project bot", kind: "direct" });
      const profiles = buildDefaultWorkflowProfilesFile();
      const models: Partial<Record<(typeof stages)[number], WorkflowModelCandidate>> = {};
      for (const stage of stages) {
        const template = profiles.profiles.default.stages[stage];
        template.primary = explicitOverride ? safe : unavailable;
        template.fallbacks = explicitOverride ? [] : [unsafe, safe];
        if (explicitOverride) models[stage] = unsafe;
      }
      fs.writeFileSync(resolveWorkflowProfilesPath(dataDir), JSON.stringify(profiles));

      const calls: Array<{ stage: string; model: string }> = [];
      const runner = new WorkflowRunner({
        kernel, dataDir, hubLessonsDir: null,
        executeTurn: async ({ stage, candidate }) => {
          calls.push({ stage, model: candidate.model });
          if (candidate.model === unavailable.model) {
            return { ok: false, text: "", error: "Permission denied" };
          }
          return { ok: true, text: stage === "review" ? makePassReviewText() : `${stage} completed` };
        },
      });
      sub.after(() => {
        runner.dispose();
        kernel.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(projectDir, { recursive: true, force: true });
      });
      const { runId } = await runner.startRun({
        projectRoomId: parent.id, projectRoot: projectDir, task: "Test read-only fallback",
        models, useWorktree: false, skipFrontend: true, gateMode: "human",
      });
      const review = await runner.waitForSettled(runId, 10_000);
      assert.ok(review?.activeGate);
      const answered = await runner.answerGate({
        runId, gateId: review.activeGate.gateId, choice: "summarize", decidedBy: "human",
      });
      assert.equal(answered.ok, true, answered.message);
      const finished = await runner.waitForSettled(runId, 10_000);
      assert.ok(finished);
      assert.equal(finished.status, "awaiting_final_review");
      for (const stage of stages) {
        assert.deepEqual(calls.filter((entry) => entry.stage === stage).map((entry) => entry.model),
          explicitOverride ? [safe.model] : [unavailable.model, safe.model], stage);
        const attempts: WorkflowStageAttempt[] = finished.stages[stage].attempts;
        assert.deepEqual(attempts.map((attempt) => attempt.model),
          explicitOverride ? [unsafe.model, safe.model] : [unavailable.model, unsafe.model, safe.model], stage);
        assert.equal(attempts.at(-2)?.failureCategory, "auth_or_access", stage);
        assert.equal(attempts.at(-1)?.outcome, "ok", stage);
      }
    });
  }
});

test("the external CLI executor rejects unisolated OpenCode in a read-only workflow", async () => {
  await assert.rejects(runExternalCliTurn("opencode-cli", {
    model: "default", prompt: "read only", readOnlyWorkflow: true,
  }), /Permission denied: opencode-cli/);
});

test("classifyWorkflowTurnFailure detects silent quota/auth/refusal/empty/turn_aborted and avoids false positives on real reports", () => {
  // Real incident from wf_20261217_0803_7118: Claude CLI exits 0 with weekly limit banner
  const weeklyLimit = classifyWorkflowTurnFailure({
    ok: true,
    text: "You've hit your weekly limit · resets Dec 19, 1am (Asia/Hong_Kong)\n\n⚠️ success: You've hit your weekly limit · resets Dec 19, 1am (Asia/Hong_Kong)",
    workflowAborted: false,
  });
  assert.equal(weeklyLimit.failed, true);
  assert.equal(weeklyLimit.category, "quota_or_billing");
  assert.equal(weeklyLimit.skipSameModelRetries, true);

  // Safety refusal short text
  const refusal = classifyWorkflowTurnFailure({
    ok: true,
    text: "I'm sorry, but I cannot assist with that request as it violates our usage policy.",
    workflowAborted: false,
  });
  assert.equal(refusal.failed, true);
  assert.equal(refusal.category, "safety_refusal");
  assert.equal(refusal.skipSameModelRetries, true);

  // Auth/access error
  const auth = classifyWorkflowTurnFailure({
    ok: true,
    text: "Authentication failed: please log in again (401 Unauthorized).",
    workflowAborted: false,
  });
  assert.equal(auth.failed, true);
  assert.equal(auth.category, "auth_or_access");
  assert.equal(auth.skipSameModelRetries, true);

  // Empty output fails unless structured tool submission was already received
  const emptyFail = classifyWorkflowTurnFailure({
    ok: true,
    text: "   \n  ",
    workflowAborted: false,
  });
  assert.equal(emptyFail.failed, true);
  assert.equal(emptyFail.category, "empty_output");

  const emptyWithTool = classifyWorkflowTurnFailure({
    ok: true,
    text: "",
    workflowAborted: false,
    hasStructuredToolSubmission: true,
  });
  assert.equal(emptyWithTool.failed, false);

  // Single-turn abort when workflow was NOT cancelled -> failover eligible
  const turnAborted = classifyWorkflowTurnFailure({
    ok: false,
    text: "",
    aborted: true,
    error: "turn timed out",
    workflowAborted: false,
  });
  assert.equal(turnAborted.failed, true);
  assert.equal(turnAborted.category, "turn_aborted");

  // Guard against false positive: genuine engineering report mentioning "weekly limit" and "quota"
  const realReport = classifyWorkflowTurnFailure({
    ok: true,
    text: [
      "## 调研结论",
      "已定位 Antigravity 双模型池配额解析问题：当 3P 池 weekly limit 归零时，前端仍展示了旧缓存。",
      "```ts",
      'const msg = "You\'ve hit your weekly limit";',
      "```",
    ].join("\n"),
    workflowAborted: false,
  });
  assert.equal(realReport.failed, false);
});

test("Silent quota-exhausted banner skips same-model retries and immediately fails over to next candidate", async () => {
  const dataDir = makeTempDir("tedcub-wf-quota-failover-");
  const projectDir = makeTempDir("tedcub-wf-proj-quota-");
  try {
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({ name: "demo · 项目 bot", kind: "direct" });
    const calls: Array<{ stage: string; mode: string; model: string }> = [];

    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      hubLessonsDir: null,
      executeTurn: async (req) => {
        calls.push({ stage: req.stage, mode: req.candidate.mode, model: req.candidate.model });
        if (req.stage === "frontend" && req.candidate.mode === "claude-cli") {
          // Simulates Claude CLI returning ok=true with weekly limit text (frontend has sameModelRetries: 1)
          return {
            ok: true,
            text: "You've hit your weekly limit · resets Dec 19, 1am (Asia/Hong_Kong)\n\n⚠️ success: You've hit your weekly limit",
          };
        }
        if (req.stage === "review") {
          return { ok: true, text: makePassReviewText("前端经备用模型接替后通过") };
        }
        return { ok: true, text: `${req.stage} completed by ${req.candidate.model}` };
      },
    });

    const started = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: projectDir,
      task: "修复前端限额展示",
      useWorktree: false,
      skipBackend: true,
      gateMode: "human",
    });

    const settled = await runner.waitForSettled(started.runId, 10_000);
    assert.ok(settled);
    assert.equal(settled.status, "waiting_gate");

    // Frontend primary (claude-cli) must be called ONLY ONCE (skipping sameModelRetries=1), then immediately fail over to gemini-cli
    const frontendCalls = calls.filter((c) => c.stage === "frontend");
    assert.equal(frontendCalls.length, 2);
    assert.equal(frontendCalls[0].mode, "claude-cli");
    assert.equal(frontendCalls[1].mode, "gemini-cli");

    const feAttempts = settled.stages.frontend.attempts;
    assert.equal(feAttempts.length, 2);
    assert.equal(feAttempts[0].outcome, "superseded");
    assert.equal(feAttempts[0].failureCategory, "quota_or_billing");
    assert.equal(feAttempts[1].outcome, "ok");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test("Single-turn abort falls back to next candidate instead of aborting the whole workflow", async () => {
  const dataDir = makeTempDir("tedcub-wf-turn-abort-");
  const projectDir = makeTempDir("tedcub-wf-proj-abort-");
  try {
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({ name: "demo · 项目 bot", kind: "direct" });
    const calls: Array<{ stage: string; mode: string; model: string }> = [];

    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      hubLessonsDir: null,
      executeTurn: async (req) => {
        calls.push({ stage: req.stage, mode: req.candidate.mode, model: req.candidate.model });
        if (req.stage === "backend" && req.candidate.mode === "codex-cli") {
          return { ok: false, text: "", aborted: true, error: "sub-turn interrupted" };
        }
        if (req.stage === "review") {
          return { ok: true, text: makePassReviewText("后端单 turn 中止后自动回退通过") };
        }
        return { ok: true, text: `${req.stage} ok` };
      },
    });

    const started = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: projectDir,
      task: "验证单 turn 中止回退",
      useWorktree: false,
      skipFrontend: true,
      gateMode: "human",
    });

    const settled = await runner.waitForSettled(started.runId, 10_000);
    assert.ok(settled);
    assert.equal(settled.status, "waiting_gate");

    const backendCalls = calls.filter((c) => c.stage === "backend");
    assert.equal(backendCalls.length, 2);
    assert.equal(backendCalls[0].mode, "codex-cli");
    assert.equal(backendCalls[1].mode, "claude-cli");
    assert.equal(settled.stages.backend.attempts[0].failureCategory, "turn_aborted");
    assert.equal(settled.stages.backend.attempts[0].outcome, "superseded");
    assert.equal(settled.stages.backend.attempts[1].outcome, "ok");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test("Exhausted candidate chain opens humanOnly switch gate, switch-model resumes only the failed stage and finishes pipeline", async () => {
  const dataDir = makeTempDir("tedcub-wf-switch-gate-");
  const projectDir = makeTempDir("tedcub-wf-proj-switch-");
  try {
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({ name: "demo · 项目 bot", kind: "direct" });
    let backendCalls = 0;
    const frontendModels: string[] = [];

    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      hubLessonsDir: null,
      executeTurn: async (req) => {
        if (req.stage === "backend") {
          backendCalls += 1;
          return { ok: true, text: "backend done" };
        }
        if (req.stage === "frontend") {
          frontendModels.push(`${req.candidate.mode}/${req.candidate.model}`);
          if (req.candidate.mode !== "openai-compatible") {
            return { ok: true, text: "You've hit your weekly limit" };
          }
          return { ok: true, text: "frontend completed by switched model" };
        }
        if (req.stage === "review") {
          return { ok: true, text: makePassReviewText("换模型后审阅通过") };
        }
        return { ok: true, text: `${req.stage} ok` };
      },
    });

    const started = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: projectDir,
      task: "验证候选耗尽后 switch-model 关口接替",
      useWorktree: false,
      gateMode: "bot-auto",
    });

    const atSwitchGate = await runner.waitForSettled(started.runId, 10_000);
    assert.ok(atSwitchGate);
    assert.equal(atSwitchGate.status, "waiting_gate");
    assert.equal(atSwitchGate.activeGate?.gateKind, "switch");
    assert.equal(atSwitchGate.activeGate?.humanOnly, true);
    assert.equal(atSwitchGate.activeGate?.failedStage, "frontend");
    assert.equal(atSwitchGate.activeGate?.failedEntryPoint, "dev");
    assert.ok(atSwitchGate.activeGate?.allowedChoices.includes("switch-model"));
    assert.ok((atSwitchGate.activeGate?.switchCandidates?.length || 0) > 0);
    assert.equal(backendCalls, 1);

    // Human picks a fresh openai-compatible model at the switch gate
    const chosenModel: WorkflowModelCandidate = {
      mode: "openai-compatible",
      model: "deepseek/deepseek-flash",
      baseUrl: "http://127.0.0.1:3425/v1",
    };
    const switchRes = await runner.answerGate({
      runId: started.runId,
      gateId: atSwitchGate.activeGate!.gateId,
      choice: "switch-model",
      decidedBy: "human",
      switchModel: chosenModel,
    });
    assert.equal(switchRes.ok, true);

    const afterSwitch = await runner.waitForSettled(started.runId, 10_000);
    assert.ok(afterSwitch);
    assert.equal(afterSwitch.status, "waiting_gate");
    assert.equal(afterSwitch.activeGate?.gateKind, "review");
    // Backend was already done before switch gate, so it must NOT have been re-executed
    assert.equal(backendCalls, 1);
    assert.equal(frontendModels[frontendModels.length - 1], "openai-compatible/deepseek/deepseek-flash");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test("Server restart recovery marks interrupted running attempts and auto-resumes interrupted run when enabled", async () => {
  const dataDir = makeTempDir("tedcub-wf-auto-resume-");
  const projectDir = makeTempDir("tedcub-wf-proj-resume-");
  try {
    const kernel = makeKernel(dataDir);
    const projectRoom = kernel.createRoom({ name: "demo · 项目 bot", kind: "direct" });
    const store = new WorkflowRunStore(dataDir);
    const now = new Date().toISOString();

    const interruptedRun: WorkflowRunState = {
      schemaVersion: 1,
      runId: "wf_restart_auto_1",
      revision: 3,
      projectRoomId: projectRoom.id,
      projectSlug: "demo",
      projectRoot: projectDir,
      profileName: "default",
      task: "验证重启自动复核接力",
      options: {
        skipFrontend: true,
        skipBackend: false,
        useWorktree: false,
        baseRef: "HEAD",
        maxRounds: 2,
        gateMode: "human",
        autoResumeAfterRestart: true,
      },
      status: "running",
      pauseReason: null,
      currentStage: "dev",
      currentRound: 0,
      autoRoundsUsed: 0,
      worktrees: { backend: null, frontend: null },
      stages: {
        research: {
          status: "done",
          activeSubRoomId: null,
          supersededSubRoomIds: [],
          attempts: [],
          latestOutputExcerpt: "contract ready",
          contractVersion: 1,
        },
        backend: {
          status: "running",
          activeSubRoomId: null,
          supersededSubRoomIds: [],
          attempts: [
            {
              attempt: 1,
              subRoomId: "sub_old",
              mode: "codex-cli",
              model: "gpt-6.2-sol",
              outcome: "running",
              error: null,
              startedAt: now,
              completedAt: null,
            },
          ],
          latestOutputExcerpt: null,
        },
        frontend: {
          status: "skipped",
          activeSubRoomId: null,
          supersededSubRoomIds: [],
          attempts: [],
          latestOutputExcerpt: null,
        },
        review: {
          status: "pending",
          activeSubRoomId: null,
          supersededSubRoomIds: [],
          attempts: [],
          latestOutputExcerpt: null,
        },
        summary: {
          status: "pending",
          activeSubRoomId: null,
          supersededSubRoomIds: [],
          attempts: [],
          latestOutputExcerpt: null,
        },
      },
      reviews: [],
      activeGate: null,
      gateDecisions: [],
      finalReview: {
        summarySubRoomId: null,
        summaryExcerpt: null,
        overlappingFiles: [],
        finalizedBy: null,
        finalizedAt: null,
      },
      createdAt: now,
      updatedAt: now,
    };
    store.saveRun(interruptedRun);

    const executedStages: string[] = [];
    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      hubLessonsDir: null,
      autoResumeInterruptedRuns: true,
      autoResumeDelayMs: 20,
      executeTurn: async (req) => {
        executedStages.push(req.stage);
        if (req.stage === "review") {
          return { ok: true, text: makePassReviewText("重启接力后审阅通过") };
        }
        return { ok: true, text: `${req.stage} resumed ok` };
      },
    });

    // Wait for auto-resume timer + pipeline completion to reach review gate
    const deadline = Date.now() + 10_000;
    let current = runner.getRun("wf_restart_auto_1");
    while (Date.now() < deadline && current && current.status !== "waiting_gate") {
      await new Promise((r) => setTimeout(r, 30));
      current = runner.getRun("wf_restart_auto_1");
    }
    runner.dispose();

    assert.ok(current);
    assert.equal(current.status, "waiting_gate");
    assert.equal(current.activeGate?.gateKind, "review");
    // Interrupted attempt #1 was cleanly finalized as server_restarted before attempt #2 succeeded
    assert.equal(current.stages.backend.attempts[0].outcome, "aborted");
    assert.equal(current.stages.backend.attempts[0].failureCategory, "server_restarted");
    assert.equal(current.stages.backend.attempts[1].outcome, "ok");
    assert.deepEqual(executedStages, ["backend", "review"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});
