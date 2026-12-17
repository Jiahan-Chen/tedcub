import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SopKernel, type WorkflowModelCandidate, type WorkflowRunState } from "@chat-sop/sop-kernel";
import { classifyWorkflowTurnFailure } from "./workflow-diagnostics.js";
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
