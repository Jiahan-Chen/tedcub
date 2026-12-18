import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildClaudeSdkMcpServers,
  buildClaudeSdkOptions,
  buildCodexAppServerThreadParams,
  buildCodexAppServerTurnParams,
  buildCodexMcpConfigMap,
  executeWorkflowTool,
  listTedcubToolSurface,
  mapAuthPresetToClaudePermissionMode,
  mapAuthPresetToCodexAppServer,
  runClaudeAgentSdkTurn,
  runCodexAppServerTurn,
} from "@chat-sop/harness-pi";
import {
  SopKernel,
  type WorkflowProfileConfig,
  type WorkflowReviewFinding,
  type WorkflowReviewRecord,
  type WorkflowStageId,
  type WorkflowStageRuntimeState,
  type WorkflowStageTemplate,
} from "@chat-sop/sop-kernel";
import {
  analyzeRoundEvolution,
  checkAndReopenOnBotOverreach,
  evaluateReviewGateAuthority,
  extractLessonSignals,
  isNitpickFinding,
  matchRoundFindings,
  runWorkflowRetrospective,
} from "./workflow-governance.js";
import {
  cleanupOwnedLongTasks,
  detectSystemdUser,
  launchWorkflowLongTask,
  probeWorkflowLongTask,
  WorkflowLongTaskSandboxError,
} from "./workflow-longtask.js";
import {
  buildDefaultWorkflowProfilesFile,
  DEFAULT_STAGE_SKILLS,
  normalizeProfilesFile,
} from "./workflow-profiles.js";
import { WorkflowRunner } from "./workflow-runner.js";
import {
  buildDefaultSkillSearchDirs,
  FRONTEND_GUARDRAIL_HEADER,
  WorkflowSkillError,
  injectStageSkillBlock,
  needsFrontendStyleGuardrail,
  renderStageSkillBlock,
  resolveWorkflowStageSkills,
} from "./workflow-skills.js";

const execFileAsync = promisify(execFile);

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function initTempGitRepo(): Promise<string> {
  const dir = mkTempDir("tedcub-wf2-repo-");
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Tedcub Test"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@tedcub.local"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "backend"), { recursive: true });
  fs.mkdirSync(path.join(dir, "frontend"), { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# Phase 2 Test Repo\n", "utf8");
  fs.writeFileSync(path.join(dir, "backend", "api.ts"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "frontend", "App.tsx"), "export const App = () => null;\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

function makeReviewRecord(round: number, findings: WorkflowReviewFinding[]): WorkflowReviewRecord {
  const blocking = findings.filter((f) => f.severity === "P0" || f.severity === "P1").length;
  const note = findings.filter((f) => f.severity === "P2").length;
  return {
    round,
    subRoomId: "room_rev_1",
    verdict: blocking === 0 ? "PASS" : "CHANGES_REQUESTED",
    blockingCount: blocking,
    noteCount: note,
    summary: `Round ${round} summary`,
    contractCheck: "OK",
    findings,
    requiredChecks: [],
    recordedAt: new Date(Date.now() + round * 1000).toISOString(),
  };
}

function makeStageTemplate(skills?: WorkflowStageTemplate["skills"]): WorkflowStageTemplate {
  return {
    primary: { mode: "openai-compatible", model: "m" },
    fallbacks: [],
    sameModelRetries: 1,
    authPreset: "workspace",
    ...(skills ? { skills } : {}),
  };
}

// =========================================================================
// 1. Governance: Round evolution, nitpick detection, authority & bot overreach
// =========================================================================

test("Phase 2.1: round evolution detects converging, nitpick_only, regression, and stagnant trends", () => {
  const r1 = makeReviewRecord(1, [
    {
      severity: "P1",
      owner: "backend",
      category: "core_blocker",
      location: "backend/api.ts:10",
      problem: "Null pointer crash when payload is empty",
      suggestion: "Validate payload",
    },
    {
      severity: "P1",
      owner: "backend",
      category: "core_blocker",
      location: "backend/auth.ts:22",
      problem: "Missing auth check on delete endpoint",
      suggestion: "Require admin role",
    },
  ]);

  const r2Converging = makeReviewRecord(2, [
    {
      severity: "P1",
      owner: "backend",
      category: "core_blocker",
      location: "backend/auth.ts:22",
      problem: "Missing auth check on delete endpoint",
      suggestion: "Require admin role",
    },
  ]);

  const evConverging = analyzeRoundEvolution([r1, r2Converging]);
  assert.deepEqual(evConverging.blockingCountsByRound, [2, 1]);
  assert.equal(evConverging.fixedFromPrevious, 1);
  assert.equal(evConverging.newlyIntroducedCount, 0);
  assert.equal(evConverging.trend, "converging");

  // Regression: new real blocker introduced -> count goes 2 -> 1 -> 2
  const r3Regression = makeReviewRecord(3, [
    r2Converging.findings[0]!,
    {
      severity: "P0",
      owner: "backend",
      category: "regression",
      location: "backend/db.ts:40",
      problem: "Transaction leak causes crash under concurrency",
      suggestion: "Release client in finally block",
    },
  ]);
  const evRegression = analyzeRoundEvolution([r1, r2Converging, r3Regression]);
  assert.deepEqual(evRegression.blockingCountsByRound, [2, 1, 2]);
  assert.equal(evRegression.newlyIntroducedCount, 1);
  assert.equal(evRegression.newlyIntroducedBreakdown.realRegressionCount, 1);
  assert.equal(evRegression.consecutiveRegressionRounds, 1);
  assert.equal(evRegression.trend, "regression_detected");

  // Nitpick classification
  const nitpickFinding: WorkflowReviewFinding = {
    severity: "P1",
    owner: "frontend",
    category: "edge_case_nitpick",
    location: "frontend/App.tsx:5",
    problem: "Button naming wording and minor comment spacing style",
    suggestion: "Rename button label",
  };
  assert.equal(isNitpickFinding(nitpickFinding), true);

  const r2NitpickOnly = makeReviewRecord(2, [nitpickFinding]);
  const evNitpick = analyzeRoundEvolution([r1, r2NitpickOnly]);
  assert.equal(evNitpick.allCurrentBlockersAreNitpick, true);
  assert.equal(evNitpick.trend, "nitpick_only");

  const r2Introduced = makeReviewRecord(2, [{ ...nitpickFinding, introducedInRound: true }]);
  const evIntroduced = analyzeRoundEvolution([r1, r2Introduced]);
  assert.equal(evIntroduced.newlyIntroducedBreakdown.realRegressionCount, 1);
  assert.equal(evIntroduced.allCurrentBlockersAreNitpick, false);
  assert.equal(evIntroduced.trend, "regression_detected");
});

test("09ac rounds 10–12 keep the existing blocker across wording and path changes", () => {
  const findings: WorkflowReviewFinding[] = [
    {
      "severity": "P1",
      "owner": "backend",
      "location": "/home/martin/AI/Strata/results/basalt-comparison/；/home/martin/AI/Strata/scripts/run_basalt_guarded.py:396-401；/home/martin/AI/Strata/evaluation/run_qwen4_nvfp4_regression.py:386-406；/home/martin/AI/Strata/evidence/basalt-2f3e47f9-20261217/verification.md:56-84",
      "problem": "无法从验收目录证明候选八档能在指定 GPU 上完成加载、推理、安全退休和原档恢复。按守护实际写出的 binary_sha256、source_commit 及 config_sha256 逐份比对，125 份清单未匹配候选，亦缺两版 MTP、DMTP 的 NVFP4 权重配 INT8 KV 的质量、速度及真实 4×512K 对照。离线配置与模拟测试不足以判断候选可上线。",
      "suggestion": "请项目 bot 在授权维护窗口先核实宿主机受管任务与已有产物，复用有效证据，仅补缺项并保留首次失败。继续使用默认 20261211，收到真实回执后再做上线判断。",
      "category": "core_blocker",
      "introducedInRound": false
    },
    {
      "severity": "P1",
      "owner": "backend",
      "location": "/home/martin/AI/Strata/results/basalt-comparison/；/home/martin/AI/Strata/scripts/run_basalt_guarded.py:396-401；/home/martin/AI/Strata/evaluation/run_qwen4_nvfp4_regression.py:386-406；/home/martin/AI/Strata/evidence/basalt-2f3e47f9-20261217/verification.md:56-84",
      "problem": "按守护写入的 binary_sha256、source_commit、config_sha256 比对 102 份顶层和 23 份嵌套清单，均无候选匹配，未发现 qwen4-regression/result.json。无法确认八档实机加载、短答、安全退休和原档恢复，也无法验收两版 MTP、DMTP 的 NVFP4 质量、速度及真实四路同时解码。",
      "suggestion": "由项目 bot 在获授权的宿主机维护窗口核实已有任务，复用合格回执并仅补缺项，保留首次失败。维持默认 20261211，待真实结果可查后复审。",
      "category": "core_blocker",
      "introducedInRound": false
    },
    {
      "severity": "P1",
      "owner": "backend",
      "location": "/home/martin/AI/Strata/evidence/basalt-2f3e47f9-20261217/verification.md:56-84，/home/martin/AI/Strata/results/basalt-comparison/",
      "problem": "递归核查 125 份实例 manifest.json，binary_sha256、source_commit、config_sha256 均无封存候选匹配，未找到 qwen4-regression/result.json。无法验证八档真实加载、短答、退休和原档恢复，也无法判断两档 Qwen4 的质量、速度及 4×512K 实际并发是否满足要求。",
      "suggestion": "由项目 bot 在授权维护窗口先核对宿主机既有任务和产物，复用有效证据，仅对缺项登记受管任务。逐档留存身份、短答、资源和退休回执，补齐 MTP、DMTP 配对实测与原档恢复，保留首次失败。复审前保持默认 20261211，不切换或重启 18300。",
      "category": "core_blocker",
      "introducedInRound": false
    }
  ];
  for (const count of [2, 3]) {
    const evolution = analyzeRoundEvolution(findings.slice(0, count).map((finding, i) =>
      makeReviewRecord(10 + i, [finding]),
    ));
    assert.equal(evolution.consecutiveRegressionRounds, 0);
    assert.equal(evolution.fixedFromPrevious, 0);
    assert.equal(evolution.newlyIntroducedCount, 0);
    assert.equal(evolution.uncertainMatching, true);
  }

  const previous = findings[2];
  const same = { ...previous, location: previous.location.split("，").reverse().join(";") + ", " + previous.location.split("，")[0] };
  const different = { ...same, problem: "删除接口接受匿名请求并绕过管理员检查", introducedInRound: true };
  const first = makeReviewRecord(12, [previous]);
  const sameEvolution = analyzeRoundEvolution([first, makeReviewRecord(13, [same])]);
  assert.equal(sameEvolution.uncertainMatching, false);
  assert.equal(sameEvolution.fixedFromPrevious, 0);
  const differentEvolution = analyzeRoundEvolution([first, makeReviewRecord(13, [different])]);
  assert.equal(differentEvolution.newlyIntroducedBreakdown.realRegressionCount, 1);
  assert.equal(differentEvolution.fixedFromPrevious, 1);

  const noFalsePositive = analyzeRoundEvolution([
    first,
    makeReviewRecord(13, [{ ...previous, location: "checks.py", introducedInRound: false, problem: "qwen4-regression/result.json 未找到，未发现回归" }]),
  ]);
  assert.equal(noFalsePositive.newlyIntroducedBreakdown.realRegressionCount, 0);

  const destructive = { ...previous, location: "checks.py", introducedInRound: false, problem: "破坏原有恢复流程，服务无法启动" };
  assert.equal(analyzeRoundEvolution([first, makeReviewRecord(13, [destructive])]).consecutiveRegressionRounds, 0);
  assert.equal(analyzeRoundEvolution([first, makeReviewRecord(13, [{ ...destructive, category: "regression" }])]).consecutiveRegressionRounds, 1);
  assert.equal(analyzeRoundEvolution([first, makeReviewRecord(13, [{ ...destructive, introducedInRound: undefined }])]).consecutiveRegressionRounds, 1);
  const distinct = analyzeRoundEvolution([first, makeReviewRecord(13, [{ ...different, introducedInRound: false }])]);
  assert.equal(distinct.fixedFromPrevious, 1);
  assert.equal(distinct.newlyIntroducedCount, 1);

  const environment = { ...previous, category: "environment_blocker", introducedInRound: true } as const;
  const environmentEvolution = analyzeRoundEvolution([makeReviewRecord(12, [environment]), makeReviewRecord(13, [environment])]);
  assert.equal(environmentEvolution.consecutiveRegressionRounds, 0);
  assert.equal(environmentEvolution.stagnantRounds, 0);
});

test("finding path subsets match identical text only with one unambiguous owner match", () => {
  const previous: WorkflowReviewFinding = {
    severity: "P1", owner: "backend", category: "environment_blocker",
    location: "evidence/report.md:1; results/gpu.json:3",
    problem: "Missing GPU host receipt", suggestion: "Attach receipt",
  };
  const shorter = { ...previous, location: "results/gpu.json:5" };
  assert.equal(matchRoundFindings([previous], [shorter]).matched.size, 1);
  assert.equal(matchRoundFindings([previous], [{ ...shorter, owner: "frontend" }]).matched.size, 0);
  assert.equal(matchRoundFindings([previous], [{ ...shorter, introducedInRound: true }]).matched.size, 0);
  assert.equal(matchRoundFindings([previous], [{ ...shorter, problem: "Missing GPU host log" }]).matched.size, 0);
  assert.equal(matchRoundFindings([previous], [{ ...shorter, location: "results/other.json" }]).matched.size, 0);
  const another = { ...previous, location: "evidence/other.md; results/gpu.json" };
  assert.equal(matchRoundFindings([previous, another], [shorter]).matched.size, 0);
  assert.equal(matchRoundFindings([shorter], [previous, another]).matched.size, 0);
});

test("explicit device identifiers affect only environment blocker wording matches", () => {
  const previous: WorkflowReviewFinding = {
    severity: "P1", owner: "backend", category: "environment_blocker", location: "evidence/report.md",
    problem: "无法从宿主机验收报告确认 GPU0 已完成推理验证", suggestion: "补充验收证据",
  };
  const current = { ...previous, problem: previous.problem.replace("GPU0", "GPU 编号 1") };
  assert.equal(matchRoundFindings([previous], [current]).matched.size, 0);
  assert.equal(matchRoundFindings([previous], [{ ...current, problem: previous.problem.replace("GPU0", "GPU 编号 0") }]).matched.size, 1);
  const asCoreBlocker = (finding: WorkflowReviewFinding): WorkflowReviewFinding => ({ ...finding, category: "core_blocker" });
  assert.equal(matchRoundFindings([asCoreBlocker(previous)], [asCoreBlocker(current)]).matched.size, 1);
});

test("environment service conflicts require disjoint explicit resources of the same kind", () => {
  const finding = (resource: string, category: WorkflowReviewFinding["category"] = "environment_blocker"): WorkflowReviewFinding => ({
    severity: "P1", owner: "backend", category, location: "evidence/report.md",
    problem: `The host validation receipt is missing from the deployment evidence folder for ${resource}.`,
    suggestion: "Attach the receipt",
  });
  const matches = (before: string, after: string, category?: WorkflowReviewFinding["category"]) =>
    matchRoundFindings([finding(before, category)], [finding(after, category)]).matched.size;
  assert.equal(matches("inference.service", "database.service"), 0);
  assert.equal(matches("localhost:4173", "127.0.0.1:4280"), 0);
  assert.equal(matches("inference.service and cache.service", "database.service and cache.service"), 1);
  assert.equal(matches("localhost:4173 and [::1]:4280", "127.0.0.1:4280 and localhost:5260"), 1);
  assert.equal(matches("inference.service", "the systemd unit"), 1);
  assert.equal(matches("run 4173 and reports/inference.service", "run 4280 and reports/database.service"), 1);
  assert.equal(matches("/tmp/localhost:4173/report", "/tmp/localhost:4280/report"), 1);
  assert.equal(matches("inference.service", "database.service", "core_blocker"), 1);
});

test("Phase 2.1: review gate authority machine-checks quota & escalations, and reopens on bot overreach", async () => {
  const dataDir = mkTempDir("tedcub-wf2-gov-data-");
  const repoDir = await initTempGitRepo();
  const worktreeBaseDir = mkTempDir("tedcub-wf2-gov-wt-");

  try {
    const kernel = new SopKernel({
      dataDir,
      rolloverSoftTokenLimit: 200_000,
      rolloverWindowTurns: 8,
    });
    const projectRoom = kernel.createRoom({
      name: "gov-proj · 项目 bot",
      kind: "direct",
    });

    // Direct unit check on authority + overreach
    const r1 = makeReviewRecord(1, [
      {
        severity: "P1",
        owner: "backend",
        category: "core_blocker",
        location: "backend/api.ts:1",
        problem: "Wrong status code returned",
        suggestion: "Return 400",
      },
    ]);
    const r2 = makeReviewRecord(2, [
      {
        severity: "P1",
        owner: "backend",
        category: "core_blocker",
        location: "backend/api.ts:1",
        problem: "Wrong status code returned",
        suggestion: "Return 400",
      },
    ]);
    const evStagnant = analyzeRoundEvolution([r1, r2]);
    const authQuotaZero = evaluateReviewGateAuthority({
      gateMode: "bot-auto",
      needsFix: true,
      evolution: evStagnant,
      botAutoGateRoundsUsed: 2,
      maxBotAutoGateRounds: 2,
    });
    assert.equal(authQuotaZero.mustEscalateToHuman, true);
    assert.equal(authQuotaZero.authority, "human");
    assert.ok(authQuotaZero.escalationReasons.includes("bot_auto_limit_exhausted"));

    const overreach = checkAndReopenOnBotOverreach(
      {
        gateId: "gate-r2",
        baseGateId: "gate-r2",
        gateKind: "review",
        round: 2,
        reason: "Need review",
        humanOnly: true,
        recommendedChoice: "stop",
        allowedChoices: ["fix-all", "summarize", "stop"],
        summary: "Stagnant",
        blockingCount: 1,
        noteCount: 0,
        openedAt: new Date().toISOString(),
        authority: authQuotaZero,
      },
      "fix-all",
      "Trying anyway",
    );
    assert.equal(overreach.rejected, true);
    assert.equal(overreach.reopenedGate?.gateId, "gate-r2-human-1");
    assert.equal(overreach.reopenedGate?.humanOnly, true);
    assert.equal(overreach.reopenedGate?.rejectedBotAnswers?.length, 1);

    // End-to-end integration inside WorkflowRunner: bot-auto gate with quota=1
    let reviewCalls = 0;
    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      worktreeBaseDir,
      getEnabledModes: () => new Set(["openai-compatible", "claude-cli", "codex-cli", "gemini-cli"]),
      executeTurn: async (req): Promise<{ ok: boolean; text: string }> => {
        if (req.stage === "review") {
          reviewCalls++;
          // Round 1: 1 blocker -> auto repair; Round 2 (maxRounds=2): introduces a NEW real regression -> gate opens for bot-auto with allowedBotChoices excluding "fix-all"
          const findings: WorkflowReviewFinding[] =
            reviewCalls === 1
              ? [
                  {
                    severity: "P1",
                    owner: "backend",
                    category: "core_blocker",
                    location: "backend/api.ts:1",
                    problem: "Bug A",
                    suggestion: "Fix A",
                  },
                ]
              : reviewCalls === 2
                ? [
                    {
                      severity: "P1",
                      owner: "backend",
                      category: "core_blocker",
                      location: "backend/cache.ts:1",
                      problem: "Previously missed cache validation",
                      suggestion: "Validate the cache entry",
                    },
                    {
                      severity: "P0",
                      owner: "backend",
                      category: "regression",
                      location: "backend/db.ts:44",
                      problem: "New transaction crash regression introduced during fix",
                      suggestion: "Revert transaction change",
                    },
                  ]
                : [];
          const blocking = findings.length;
          const reviewObj = {
            verdict: blocking === 0 ? "PASS" : "CHANGES_REQUESTED",
            summary: `round ${reviewCalls}`,
            contractCheck: "OK",
            findings,
            requiredChecks: [],
          };
          return {
            ok: true,
            text: `review round ${reviewCalls}\n\n\`\`\`json:workflow-review\n${JSON.stringify(reviewObj)}\n\`\`\``,
          };
        }
        return { ok: true, text: `${req.stage} ok` };
      },
    });

    const run = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: repoDir,
      task: "Test bot-auto gate quota and overreach reopen",
      profile: "default",
      useWorktree: true,
      skipFrontend: true,
      maxRounds: 1,
      gateMode: "bot-auto",
      maxBotAutoGateRounds: 1,
    });

    const atGate = await runner.waitForSettled(run.runId, 15_000);
    assert.equal(atGate?.status, "waiting_gate");
    assert.ok(atGate?.activeGate?.evolution);
    assert.deepEqual(atGate?.activeGate?.evolution?.blockingCountsByRound, [1, 2]);
    assert.equal(atGate?.activeGate?.evolution?.trend, "regression_detected");
    assert.equal(atGate?.activeGate?.authority?.authority, "project-bot");
    assert.equal(atGate?.activeGate?.authority?.botAutoGateRoundsRemaining, 1);

    // 1) Bot tries an unauthorized choice ("fix-all" is forbidden when a real regression was introduced!)
    const rejected = await runner.answerGate({
      runId: run.runId,
      gateId: atGate!.activeGate!.gateId,
      choice: "fix-all",
      decidedBy: "project-bot",
      reason: "Blind retry",
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.statusCode, 403);
    assert.ok(rejected.run?.activeGate?.humanOnly, "Gate must reopen locked to humanOnly");
    assert.match(rejected.run?.activeGate?.gateId || "", /-human-1$/);
    assert.equal(rejected.run?.activeGate?.rejectedBotAnswers?.length, 1);

    // 2) Human steps in and approves fix-all -> round 3 passes -> review-pass gate opens for bot-auto
    const humanRes = await runner.answerGate({
      runId: run.runId,
      gateId: rejected.run!.activeGate!.gateId,
      choice: "fix-all",
      decidedBy: "human",
      reason: "Finish Bug B",
    });
    assert.equal(humanRes.ok, true);

    const passGate = await runner.waitForSettled(run.runId, 15_000);
    assert.equal(passGate?.status, "waiting_gate");
    assert.equal(passGate?.activeGate?.blockingCount, 0);
    assert.equal(passGate?.activeGate?.recommendedChoice, "summarize");
    assert.equal(passGate?.activeGate?.authority?.authority, "project-bot");

    // 3) Now project-bot legitimately approves entering summary
    const botSummarize = await runner.answerGate({
      runId: run.runId,
      gateId: passGate!.activeGate!.gateId,
      choice: "summarize",
      decidedBy: "project-bot",
      reason: "All blockers resolved",
    });
    assert.equal(botSummarize.ok, true);

    const finalState = await runner.waitForSettled(run.runId, 15_000);
    assert.equal(finalState?.status, "awaiting_final_review");
    // Retrospective ran read-only and extracted signals from multi-round review/gate history!
    assert.ok(finalState?.retrospective);
    assert.equal(finalState?.retrospective?.status, "written");
    assert.ok((finalState?.retrospective?.extractedCount || 0) >= 1);
    assert.ok(finalState?.retrospective?.writtenPaths.some((p) => fs.existsSync(p)));

    await runner.finalizeRun({ runId: run.runId, action: "cleanup_worktrees", force: true });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(worktreeBaseDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 2. Dual-Track Stage Skills (required / available, preflight, guardrail)
// =========================================================================

test("Phase 2.2: dual-track skills resolve, hash, inject prompts, enforce frontend guardrail, and fail fast on missing skills", () => {
  const root = mkTempDir("tedcub-wf2-skills-");
  try {
    const skillADir = path.join(root, "skills", "skill-alpha");
    const skillBDir = path.join(root, "skills", "skill-beta");
    const uiSkillDir = path.join(root, "skills", "gemini-frontend-design");
    fs.mkdirSync(skillADir, { recursive: true });
    fs.mkdirSync(skillBDir, { recursive: true });
    fs.mkdirSync(uiSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillADir, "SKILL.md"),
      "---\nname: skill-alpha\ndescription: Alpha skill desc\n---\n# Alpha Rule\nAlways validate inputs.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(skillBDir, "SKILL.md"),
      "---\nname: skill-beta\ndescription: Beta skill desc\n---\n# Beta Rule\nCheck edge cases.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(uiSkillDir, "SKILL.md"),
      "---\nname: gemini-frontend-design\ndescription: UI design\n---\n# UI Design\nUse cohesive palette.\n",
      "utf8",
    );

    const searchDirs = [{ dir: path.join(root, "skills"), source: "test-skills" }];
    const emptyProfile: WorkflowProfileConfig = {
      description: "test",
      stages: {
        research: makeStageTemplate({ available: ["skill-beta"] }),
        backend: makeStageTemplate(),
        frontend: makeStageTemplate(),
        review: makeStageTemplate(),
        summary: makeStageTemplate(),
      },
    };

    // Append mode merges profile available skills + task required/available
    const resolved = resolveWorkflowStageSkills({
      profile: emptyProfile,
      profileName: "test",
      skillMode: "append",
      skills: {
        research: { required: ["skill-alpha"] },
        frontend: { required: ["skill-alpha"] },
      },
      searchDirs,
      allowedRoots: [root],
    });

    assert.equal(resolved.resolvedSkills.research.required.length, 1);
    assert.equal(resolved.resolvedSkills.research.required[0]!.name, "skill-alpha");
    assert.match(resolved.resolvedSkills.research.required[0]!.sha256, /^[0-9a-f]{64}$/);
    assert.equal(resolved.resolvedSkills.research.available.length, 1);
    assert.equal(resolved.resolvedSkills.research.available[0]!.name, "skill-beta");

    // Frontend without UI design skill triggers style preservation guardrail
    assert.equal(needsFrontendStyleGuardrail(resolved.resolvedSkills.frontend.required), true);
    const feBlock = renderStageSkillBlock("frontend", resolved.resolvedSkills.frontend);
    assert.ok(feBlock.includes(FRONTEND_GUARDRAIL_HEADER));
    assert.ok(feBlock.includes("skill-alpha"));
    assert.ok(feBlock.includes(path.join(skillADir, "SKILL.md")));
    assert.ok(feBlock.includes("sha256:"));

    // Frontend WITH gemini-frontend-design does NOT trigger preserve-style guardrail
    const resolvedWithUi = resolveWorkflowStageSkills({
      profile: emptyProfile,
      profileName: "test",
      skillMode: "replace",
      skills: {
        frontend: { required: ["gemini-frontend-design"] },
      },
      searchDirs,
      allowedRoots: [root],
    });
    assert.equal(needsFrontendStyleGuardrail(resolvedWithUi.resolvedSkills.frontend.required), false);

    // Inject into brief
    const brief = injectStageSkillBlock("Base brief text", feBlock);
    assert.ok(brief.startsWith("Base brief text"));
    assert.ok(brief.includes("skill-alpha"));

    // Preflight failure when skill does not exist
    assert.throws(
      () =>
        resolveWorkflowStageSkills({
          profile: emptyProfile,
          profileName: "test",
          skills: { backend: { required: ["non-existent-skill-xyz"] } },
          searchDirs,
          allowedRoots: [root],
        }),
      (err: unknown) => err instanceof WorkflowSkillError,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. Long-Task Isolation (systemd-user / detached), Lost-Process Grace, Scoped Cleanup
// =========================================================================

test("Phase 2.3: long-task launch, exit receipt, bounded lost-process convergence, and scoped cleanup", async (t) => {
  const runDir = mkTempDir("tedcub-wf2-lt-");
  const cwd = path.join(runDir, "project");
  const control = path.join(runDir, "control");
  const access = { preset: "full-auto" as const, writableRoots: [cwd], controlDirectory: control };
  try {
    // Bounded grace period on lost process without receipt
    const ghostRecord = {
      taskId: "ghost-1",
      runId: "wf_test_lt",
      stage: "backend" as const,
      command: "sleep 1",
      cwd: runDir,
      launchMode: "detached" as const,
      pid: 99999999,
      wrapperPid: 99999998,
      logPath: path.join(runDir, "ghost.log"),
      metaPath: path.join(runDir, "ghost.meta.json"),
      status: "running" as const,
      ownedByRun: true,
      startedAt: new Date().toISOString(),
    };
    const t0 = Date.now();
    const p1 = await probeWorkflowLongTask(ghostRecord, {
      grace: { minProbes: 2, minMs: 500 },
      nowMs: t0,
    });
    assert.equal(p1.status, "running", "First lost probe stays within grace window");
    assert.equal(p1.processLostCount, 1);

    const p2 = await probeWorkflowLongTask(p1, {
      grace: { minProbes: 2, minMs: 500 },
      nowMs: t0 + 600,
    });
    assert.equal(p2.status, "failed", "Second lost probe past minMs converges to failed");
    assert.match(p2.summary || "", /process_lost_without_receipt/);

    // Live launch and exit receipts require the OS sandbox.
    fs.mkdirSync(cwd);
    let quick;
    try {
      quick = await launchWorkflowLongTask({
        runId: "wf_test_lt", stage: "backend", taskId: "quick-ok", command: "echo HELLO_LT && exit 0",
        cwd, runDir: control, access, forceDetached: true,
      });
    } catch (error) {
      if (!(error instanceof WorkflowLongTaskSandboxError)) throw error;
      assert.equal(fs.existsSync(control), false);
      return t.skip(error.message);
    }
    assert.equal(quick.ownedByRun, true);
    assert.equal(quick.launchMode, "detached");

    let probed = quick;
    for (let i = 0; i < 30; i++) {
      probed = await probeWorkflowLongTask(probed);
      if (probed.status !== "running") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(probed.status, "done");
    assert.equal(probed.exitCode, 0);
    const logContent = fs.readFileSync(probed.logPath, "utf8");
    assert.ok(logContent.includes("HELLO_LT"));
    assert.ok(logContent.includes("__TEDCUB_EXIT:0__"));

    // Scoped cleanup stops ONLY ownedByRun tasks and skips external tasks
    const sleepTask = await launchWorkflowLongTask({
      runId: "wf_test_lt",
      stage: "backend",
      taskId: "long-sleep",
      command: "sleep 60",
      cwd,
      runDir: control,
      access,
      forceDetached: true,
    });
    const externalRecord = {
      ...sleepTask,
      taskId: "external-untouched",
      ownedByRun: false,
      pid: 99999997,
    };
    const cleaned = await cleanupOwnedLongTasks([sleepTask, externalRecord]);
    assert.deepEqual(cleaned.cleanedTaskIds, ["long-sleep"]);
    assert.deepEqual(cleaned.skippedExternalTaskIds, ["external-untouched"]);
    assert.equal(cleaned.tasks[0]!.status, "stopped");
    assert.equal(cleaned.tasks[1]!.status, "running");

    // If systemd --user is available on this Linux host, smoke-test systemd-user mode too.
    const hasSystemd = await detectSystemdUser();
    if (hasSystemd) {
      const sdTask = await launchWorkflowLongTask({
        runId: "wf_test_sd",
        stage: "backend",
        taskId: "sd-smoke",
        command: "echo SYSTEMD_USER_OK && exit 0",
        cwd,
        runDir: control,
        access,
        forceDetached: false,
      });
      assert.equal(sdTask.launchMode, "systemd-user");
      assert.ok(sdTask.unitName?.startsWith("tedcub-wf-"));
      let sdProbed = sdTask;
      for (let i = 0; i < 40; i++) {
        sdProbed = await probeWorkflowLongTask(sdProbed);
        if (sdProbed.status !== "running") break;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(sdProbed.status, "done");
      assert.equal(sdProbed.exitCode, 0);
      assert.ok(fs.readFileSync(sdProbed.logPath, "utf8").includes("SYSTEMD_USER_OK"));
    }
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. Read-Only Retrospective Extraction & Graceful Degradation
// =========================================================================

test("Phase 2.4: retrospective extracts signals, writes markdown drafts, and degrades gracefully on write error", () => {
  const runDir = mkTempDir("tedcub-wf2-retro-");
  try {
    const emptyStages = {} as Record<WorkflowStageId, WorkflowStageRuntimeState>;
    const reviews = [
      makeReviewRecord(1, [
        {
          severity: "P1",
          owner: "backend",
          category: "core_blocker",
          location: "backend/api.ts:12",
          problem: "Unhandled promise rejection on DB timeout",
          suggestion: "Wrap in try/catch",
        },
      ]),
      makeReviewRecord(2, []),
    ];

    const signals = extractLessonSignals({
      reviews,
      gateDecisions: [],
      stages: emptyStages,
    });
    assert.ok(signals.length >= 1);

    const written = runWorkflowRetrospective({
      runId: "wf_retro_1",
      projectRoot: "/tmp/proj",
      projectSlug: "proj",
      runDir,
      reviews,
      gateDecisions: [],
      stages: emptyStages,
    });
    assert.equal(written.status, "written");
    assert.equal(written.writtenPaths.length, 1);
    assert.ok(fs.readFileSync(written.writtenPaths[0]!, "utf8").includes("Unhandled promise rejection"));

    // Graceful degradation on I/O failure (must NEVER throw)
    const degraded = runWorkflowRetrospective({
      runId: "wf_retro_2",
      projectRoot: "/tmp/proj",
      projectSlug: "proj",
      runDir,
      reviews,
      gateDecisions: [],
      stages: emptyStages,
      writeFile: () => {
        throw new Error("EACCES: read-only filesystem");
      },
    });
    assert.equal(degraded.status, "degraded");
    assert.match(degraded.warning || "", /EACCES/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 5. Claude Agent SDK & Codex App-Server Protocol Builders + CLI Fallback
// =========================================================================

test("Phase 2.5: Claude Agent SDK and Codex App-Server parameter mapping and transport override fallback", async () => {
  // Claude Agent SDK permission mapping & option builder
  assert.equal(mapAuthPresetToClaudePermissionMode("readonly"), "plan");
  assert.equal(mapAuthPresetToClaudePermissionMode("workspace"), "acceptEdits");
  assert.equal(mapAuthPresetToClaudePermissionMode("full-auto"), "bypassPermissions");

  const claudeMcp = buildClaudeSdkMcpServers([
    {
      name: "tedcub",
      type: "http",
      url: "http://127.0.0.1:3789/mcp",
      headers: [{ name: "Authorization", value: "Bearer tok" }],
    },
    { name: "local", type: "stdio", command: "node", args: ["bridge.js"] },
  ]);
  assert.deepEqual(claudeMcp?.tedcub, {
    type: "http",
    url: "http://127.0.0.1:3789/mcp",
    headers: { Authorization: "Bearer tok" },
  });
  assert.deepEqual(claudeMcp?.local, {
    type: "stdio",
    command: "node",
    args: ["bridge.js"],
  });

  const claudeOpts = buildClaudeSdkOptions({
    binary: "claude",
    model: "claude-opus-4-6",
    effort: "high",
    cwd: "/tmp",
    authPreset: "workspace",
    rawSessionId: "sess-123",
    additionalDirectories: ["/media/data"],
    mcpServers: [{ name: "tedcub", type: "http", url: "http://127.0.0.1:3789/mcp" }],
    abortController: new AbortController(),
  });
  assert.equal(claudeOpts.model, "claude-opus-4-6");
  assert.equal(claudeOpts.effort, "high");
  assert.equal(claudeOpts.permissionMode, "acceptEdits");
  assert.equal(claudeOpts.resume, "sess-123");
  assert.deepEqual(claudeOpts.additionalDirectories, ["/media/data"]);

  const granular = { granular: { mcp_elicitations: true, rules: false, sandbox_approval: false } };
  // Codex App-Server permission mapping & thread/turn param builders
  assert.deepEqual(mapAuthPresetToCodexAppServer("readonly"), {
    approvalPolicy: "on-request",
    sandbox: "read-only",
  });
  assert.deepEqual(mapAuthPresetToCodexAppServer("workspace"), {
    approvalPolicy: granular,
    sandbox: "workspace-write",
  });
  assert.deepEqual(mapAuthPresetToCodexAppServer("full-auto"), {
    approvalPolicy: granular,
    sandbox: "danger-full-access",
  });

  const codexMcp = buildCodexMcpConfigMap([
    { name: "tedcub", type: "http", url: "http://127.0.0.1:3789/mcp" },
  ]) as { mcp_servers?: Record<string, unknown> } | undefined;
  assert.deepEqual(codexMcp?.mcp_servers?.tedcub, { url: "http://127.0.0.1:3789/mcp" });

  const threadParams = buildCodexAppServerThreadParams({
    model: "gpt-5.4",
    cwd: "/tmp",
    authPreset: "workspace",
    mcpServers: [{ name: "tedcub", type: "http", url: "http://127.0.0.1:3789/mcp" }],
  });
  assert.equal(threadParams.model, "gpt-5.4");
  assert.equal(threadParams.sandbox, "workspace-write");
  assert.deepEqual(threadParams.approvalPolicy, granular);

  const turnParams = buildCodexAppServerTurnParams({
    threadId: "thr_1",
    prompt: "Hello",
    model: "gpt-5.4",
    effort: "high",
    cwd: "/tmp",
  });
  assert.equal(turnParams.threadId, "thr_1");
  assert.equal(turnParams.effort, "high");
  assert.deepEqual(turnParams.input, [{ type: "text", text: "Hello", text_elements: [] }]);

  const turn = { threadId: "thr_1", prompt: "check", cwd: "/tmp" };
  assert.deepEqual(buildCodexAppServerTurnParams({
    ...turn, authPreset: "workspace", additionalDirectories: ["/media/data"],
  }).sandboxPolicy, { type: "workspaceWrite", writableRoots: ["/media/data"], networkAccess: false });
  assert.deepEqual(buildCodexAppServerTurnParams({
    ...turn, authPreset: "readonly",
  }).sandboxPolicy, { type: "readOnly", networkAccess: false });

  // Transport override forces clean null fallback to CLI
  const prevClaude = process.env.TEDCUB_CLAUDE_TRANSPORT;
  const prevCodex = process.env.TEDCUB_CODEX_TRANSPORT;
  try {
    process.env.TEDCUB_CLAUDE_TRANSPORT = "cli";
    process.env.TEDCUB_CODEX_TRANSPORT = "cli";
    const claudeFallback = await runClaudeAgentSdkTurn({
      binary: "claude",
      scopeSessionId: (s: string) => `claude:${s}`,
      opts: { model: "claude-opus-4-6", prompt: "hi" },
    });
    const codexFallback = await runCodexAppServerTurn({
      binary: "codex",
      scopeSessionId: (s: string) => `codex:${s}`,
      opts: { model: "gpt-5.4", prompt: "hi" },
    });
    assert.equal(claudeFallback, null);
    assert.equal(codexFallback, null);
  } finally {
    if (prevClaude === undefined) delete process.env.TEDCUB_CLAUDE_TRANSPORT;
    else process.env.TEDCUB_CLAUDE_TRANSPORT = prevClaude;
    if (prevCodex === undefined) delete process.env.TEDCUB_CODEX_TRANSPORT;
    else process.env.TEDCUB_CODEX_TRANSPORT = prevCodex;
  }
});

// =========================================================================
// 6. Cutover Phase A: Built-in 11 hub-* skills + profile whitelist upgrade + long-task tool + Hub lessons convergence
// =========================================================================

test("Phase A.1: built-in 11 hub-* skills & 5-stage default available whitelists resolve cleanly with SHA-256 and preserve explicit empty skills", () => {
  const defaults = buildDefaultWorkflowProfilesFile();
  for (const profileKey of ["default", "local-only", "magpie-only"]) {
    const profile = defaults.profiles[profileKey]!;
    for (const stage of ["research", "frontend", "backend", "review", "summary"] as const) {
      const sk = profile.stages[stage].skills as { available?: string[]; required?: string[] };
      assert.deepEqual(sk.available, [...DEFAULT_STAGE_SKILLS[stage].available]);
      assert.deepEqual(sk.required, []);
    }
  }

  // Historical profiles without `skills` auto-upgrade; explicit `available: []` is preserved
  const legacyRaw = structuredClone(defaults);
  delete (legacyRaw.profiles.default.stages.research as { skills?: unknown }).skills;
  legacyRaw.profiles.default.stages.frontend.skills = { available: [], required: [] };
  const normalized = normalizeProfilesFile(legacyRaw);
  assert.deepEqual(
    (normalized.profiles.default.stages.research.skills as { available?: string[] }).available,
    [...DEFAULT_STAGE_SKILLS.research.available],
  );
  assert.deepEqual(
    (normalized.profiles.default.stages.frontend.skills as { available?: string[] }).available,
    [],
  );

  // Real skill resolution on this host: all 5 stages of default profile resolve with SHA-256 & zero SKILL_NOT_FOUND
  const resolved = resolveWorkflowStageSkills({
    profile: defaults.profiles.default,
    profileName: "default",
    searchDirs: buildDefaultSkillSearchDirs(),
  });
  for (const stage of ["research", "frontend", "backend", "review", "summary"] as const) {
    assert.equal(resolved.resolvedSkills[stage].available.length, DEFAULT_STAGE_SKILLS[stage].available.length);
    for (const item of resolved.resolvedSkills[stage].available) {
      assert.match(item.sha256, /^[0-9a-f]{64}$/);
      assert.ok(fs.existsSync(item.path));
    }
  }
});

test("Phase A.2: tedcub_workflow exposes start_longtask / list_longtasks / stop_longtask with cwd boundary, stage scoping, and ownedByRun guard", async () => {
  const dataDir = mkTempDir("tedcub-wfa-lt-data-");
  const repoDir = mkTempDir("tedcub-wfa-lt-project-");
  const outsideDir = mkTempDir("tedcub-wfa-outside-");
  const hubLessonsDir = mkTempDir("tedcub-wfa-lessons-");
  const kernel = new SopKernel({
    dataDir,
    rolloverSoftTokenLimit: 200_000,
    rolloverWindowTurns: 8,
  });

  async function waitFor<T>(fn: () => T | null | undefined, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error("Timed out waiting for condition");
  }

  try {
    const projectRoom = kernel.createRoom({
      name: "Phase A Project Bot",
      kind: "direct",
    });

    let reviewCalls = 0;
    const runner = new WorkflowRunner({
      kernel,
      dataDir,
      hubLessonsDir,
      getEnabledModes: () => new Set(["openai-compatible"]),
      launchLongTask: async (input) => ({
        taskId: input.taskId ?? "fixture", runId: input.runId, stage: input.stage,
        command: input.command, cwd: input.cwd, launchMode: "detached", ownedByRun: true,
        logPath: path.join(input.runDir, "mock-task.log"), metaPath: path.join(input.runDir, "mock-task.json"),
        status: "running", startedAt: new Date().toISOString(),
      }),
      wakeProjectBotForGate: ({ runId, gate }) => {
        void runner.answerGate({
          runId,
          gateId: gate.gateId,
          choice: gate.recommendedChoice,
          decidedBy: "project-bot",
          reason: `按推荐动作 ${gate.recommendedChoice} 推进`,
        });
      },
      executeTurn: async (req) => {
        if (req.stage === "research") {
          assert.ok(!req.prompt.includes("start_longtask"));
          return { ok: true, text: "Contract ready" };
        }
        if (req.stage === "backend" || req.stage === "frontend") {
          assert.ok(req.prompt.includes("start_longtask"));
          return { ok: true, text: `${req.stage} done` };
        }
        if (req.stage === "review") {
          assert.ok(!req.prompt.includes("start_longtask"));
          reviewCalls += 1;
          // Round 1 blocking -> Round 2 pass so retrospective extracts a real signal
          if (reviewCalls === 1) {
            return {
              ok: true,
              text:
                '```json:workflow-review\n{"verdict":"CHANGES_REQUESTED","summary":"Fix input validation guard","contractCheck":"ok","requiredChecks":["npm test"],"findings":[{"severity":"P1","owner":"backend","location":"backend/api.ts:1","problem":"Missing payload schema validation causes uncaught runtime error on malformed requests","suggestion":"Validate incoming payload fields before processing and return HTTP 400 with error detail"}]}\n```',
            };
          }
          return {
            ok: true,
            text:
              '```json:workflow-review\n{"verdict":"PASS","summary":"Looks good","contractCheck":"ok","requiredChecks":["npm test"],"findings":[]}\n```',
          };
        }
        return { ok: true, text: "Summary complete." };
      },
    });

    const run = await runner.startRun({
      projectRoomId: projectRoom.id,
      projectRoot: repoDir,
      task: "Phase A tool & retrospective verification",
      profile: "magpie-only",
      hostAccess: true,
      useWorktree: false,
      gateMode: "bot-auto",
    });

    const finished = await waitFor(
      () => {
        const cur = runner.getRun(run.runId);
        return cur && cur.status === "awaiting_final_review" ? cur : null;
      },
      4_000,
    ).catch((err) => {
      const cur = runner.getRun(run.runId);
      throw new Error(
        `${(err as Error).message}; status=${cur?.status} round=${cur?.currentRound} stage=${cur?.currentStage} gate=${JSON.stringify(cur?.activeGate)} stages=${JSON.stringify(Object.fromEntries(Object.entries(cur?.stages || {}).map(([k, v]) => [k, v.status])))}`,
      );
    });

    // Hub lessons convergence wrote <hubLessonsDir>/pending/<runId>.md
    const hubLessonFile = path.join(hubLessonsDir, "pending", `${finished.runId}.md`);
    assert.equal(finished.retrospective?.status, "written");
    assert.ok(fs.existsSync(hubLessonFile), `Expected Hub lesson file at ${hubLessonFile}`);

    // Stage sub-room sees tedcub_workflow in tool surface (and review sub-room sees both)
    const host = runner.createToolHost();
    const backendSubRoomId = finished.stages.backend.activeSubRoomId!;
    const reviewSubRoomId = finished.stages.review.activeSubRoomId!;
    const backendTools = listTedcubToolSurface(kernel, { defaultRoomId: backendSubRoomId, workflowHost: host });
    const reviewTools = listTedcubToolSurface(kernel, { defaultRoomId: reviewSubRoomId, workflowHost: host });
    assert.ok(backendTools.some((t) => t.name === "tedcub_workflow"));
    assert.ok(reviewTools.some((t) => t.name === "tedcub_workflow"));
    assert.ok(reviewTools.some((t) => t.name === "tedcub_workflow_submit_review"));

    for (const stage of ["research", "review", "summary"] as const) {
      const roomId = finished.stages[stage].activeSubRoomId!;
      for (const action of ["start_longtask", "stop_longtask"]) {
        const denied = await executeWorkflowTool(kernel, roomId, {
          action, stage: "backend", command: "echo blocked", taskId: "blocked",
        }, host);
        assert.equal(denied.ok, false);
        assert.match(denied.text, /只读/);
      }
    }

    // Stage sub-room cannot start nested runs or stop parent run
    const deniedStart = await executeWorkflowTool(
      kernel,
      backendSubRoomId,
      { action: "start", projectRoot: repoDir, task: "nested" },
      host,
    );
    assert.equal(deniedStart.ok, false);

    // Outside cwd rejected with 403
    const outsideRes = await executeWorkflowTool(
      kernel,
      backendSubRoomId,
      { action: "start_longtask", command: "echo hi", cwd: outsideDir },
      host,
    );
    assert.equal(outsideRes.ok, false);
    assert.match(outsideRes.text, /边界之外/);

    // Valid start_longtask auto-binds runId & stage from backend sub-room
    const started = await executeWorkflowTool(
      kernel,
      backendSubRoomId,
      { action: "start_longtask", command: "sleep", args: ["15"], label: "smoke-sleep" },
      host,
    );
    assert.equal(started.ok, true, started.text);

    const listed = await executeWorkflowTool(
      kernel,
      backendSubRoomId,
      { action: "list_longtasks" },
      host,
    );
    assert.equal(listed.ok, true);
    assert.match(listed.text, /smoke-sleep/);
    assert.match(listed.text, /isolation=bwrap/);

    const latestRun = runner.getRun(finished.runId)!;
    assert.equal(latestRun.longTasks?.length, 1);
    const taskId = latestRun.longTasks![0]!.taskId;

    const unrelatedRoom = kernel.createRoom({ name: "Other project", kind: "direct" });
    const frontendSubRoomId = finished.stages.frontend.activeSubRoomId!;
    const foreignStart = await executeWorkflowTool(kernel, unrelatedRoom.id, {
      action: "start_longtask", runId: finished.runId, stage: "backend", command: "printf blocked",
    }, host);
    assert.match(foreignStart.text, /无权/);
    for (const roomId of [unrelatedRoom.id, frontendSubRoomId]) {
      const foreignStop = await executeWorkflowTool(kernel, roomId, {
        action: "stop_longtask", runId: finished.runId, taskId,
      }, host);
      assert.equal(foreignStop.ok, false);
      assert.match(foreignStop.text, /无权/);
    }
    assert.deepEqual(runner.getRun(finished.runId)!.longTasks, latestRun.longTasks);

    // stop_longtask terminates owned task
    const stopped = await executeWorkflowTool(
      kernel,
      backendSubRoomId,
      { action: "stop_longtask", taskId },
      host,
    );
    assert.equal(stopped.ok, true, stopped.text);
    const afterStop = runner.getRun(finished.runId)!;
    assert.equal(afterStop.longTasks?.[0]?.status, "stopped");
  } finally {
    kernel.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(hubLessonsDir, { recursive: true, force: true });
  }
});
