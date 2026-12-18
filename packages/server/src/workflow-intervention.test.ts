import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { ChatSopEngine, executeWorkflowTool } from "@chat-sop/harness-pi";
import { SopKernel, type WorkflowGateState, type WorkflowReviewFinding, type WorkflowRunState } from "@chat-sop/sop-kernel";
import { materializeContractSnapshot, mirrorCleanSharedContracts, workflowContractOptions } from "./workflow-contract.js";
import { analyzeRoundEvolution, evaluateReviewGateAuthority } from "./workflow-governance.js";
import { deliverGateDecision, WorkflowGateWakeQueue, type PendingGateWake } from "./workflow-gate-wake.js";
import { interventionTestFiles, runInterventionTests } from "./workflow-intervention-edits.js";
import { WorkflowRunner, type WorkflowRunnerDeps } from "./workflow-runner.js";
import { WorkflowRunStore } from "./workflow-store.js";

const issue = (owner: "backend" | "frontend", location = `${owner}/api.ts:1`): WorkflowReviewFinding => ({
  owner, location, severity: "P1", category: "core_blocker", problem: "Request fails on the normal path",
  suggestion: "Check the request contract and test it",
});

function review(findings: WorkflowReviewFinding[]) {
  const result = { verdict: findings.length ? "CHANGES_REQUESTED" : "PASS", findings,
    summary: "Independent review", contractCheck: "OK", requiredChecks: [] };
  return { ok: true, text: "\n\n```json:workflow-review\n" + JSON.stringify(result) + "\n```" };
}

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function fixture(
  t: TestContext, executeTurn: NonNullable<WorkflowRunnerDeps["executeTurn"]>, overrides: Partial<WorkflowRunnerDeps> = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-0912-"));
  const source = path.join(root, "source");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(source);
  const git = async (...args: string[]) => (await promisify(execFile)("git", [
    "-c", "user.name=Tedcub", "-c", "user.email=test@tedcub.local", "-C", source, ...args,
  ], { encoding: "utf8" })).stdout.trim();
  await git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(source, "packages/shared"), { recursive: true });
  fs.writeFileSync(path.join(source, "packages/shared/cursor.ts"), "export const cursor = 'v1';\n");
  fs.writeFileSync(path.join(source, "packages/shared/dirty.ts"), "original\n");
  fs.writeFileSync(path.join(source, "index.ts"), "const version = 1;\n");
  fs.writeFileSync(path.join(source, "contract.test.js"), "require('node:test')('fixture', () => {});\n");
  fs.writeFileSync(path.join(source, "register.ts"), "server.delete('/api/legacy', handler);\n");
  fs.mkdirSync(path.join(source, "service"));
  fs.writeFileSync(path.join(source, "service/index.ts"), [
    "app.post('/api/items', (req, res) => {",
    ...Array.from({ length: 20 }, (_, index) => `  // unchanged handler context ${index}`),
    "  const options = {",
    "    previousPageKey: req.body.previousPageKey,",
    "  };",
    "  return res.json({ previousResponseKey: options.previousPageKey });",
    "});", "",
  ].join("\n"));
  await git("add", ".");
  await git("update-ref", "refs/heads/main", await git("commit-tree", await git("write-tree"), "-m", "seed"));
  const kernel = new SopKernel({ dataDir, rolloverSoftTokenLimit: 200000, rolloverWindowTurns: 8 });
  const mother = kernel.createRoom({ name: "Proposal 0912", kind: "direct" });
  const notices: string[] = [];
  const wakes: PendingGateWake[] = [];
  const deps: WorkflowRunnerDeps = {
    dataDir, kernel, executeTurn, hubLessonsDir: null, worktreeBaseDir: path.join(root, "trees"),
    getEnabledModes: () => new Set(["openai-compatible", "claude-cli", "codex-cli", "gemini-cli"]),
    onRoomMessagesUpdated: (roomId) => { if (roomId === mother.id) notices.push(roomId); },
    wakeProjectBotForGate: (entry) => wakes.push(entry),
    runInterventionTests: async () => 1,
    ...overrides,
  };
  const runner = new WorkflowRunner(deps);
  t.after(() => { runner.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const start = (options: Partial<Parameters<WorkflowRunner["startRun"]>[0]> = {}) => runner.startRun({
    projectRoomId: mother.id, projectRoot: source, task: "Proposal 0912 regression",
    useWorktree: true, gateMode: "bot-auto", notificationMode: "quiet", ...options,
  });
  return { runner, mother, source, deps, notices, wakes, start };
}

const done = { ok: true, text: "Verified stage output" };

const interventionTests = { backend: ["contract.test.js"] };
const replacement = (before: number, after: number, file = "index.ts") => ({
  role: "backend", file, before: `version = ${before}`, after: `version = ${after}`,
});

test("intervention test-file validation accepts JSX and TSX and rejects other suffixes", async (t) => {
  const { runner, start } = await fixture(t, async ({ stage }) => stage === "review" ? review([]) : done);
  const run = await start();
  const settled = (await runner.waitForSettled(run.runId, 8000))!;
  const root = settled.worktrees.backend!.path;
  const accepted = ["component.test.tsx", "component.spec.jsx", "module.test.mts"];
  const rejected = ["component.test.sh", "component.spec.html", "component.test.mtsx", "component.tsx"];
  for (const name of [...accepted, ...rejected]) fs.writeFileSync(path.join(root, name), "");
  assert.deepEqual(interventionTestFiles(settled, "backend", accepted, () => true), accepted);
  for (const name of rejected) {
    assert.throws(() => interventionTestFiles(settled, "backend", [name], () => true), /Node\.js/);
  }
});

for (const repairParallelMode of ["serial_on_both", "parallel"] as const) {
  test(`repair mode ${repairParallelMode} preserves initial parallelism and hands off only when serial`, async (t) => {
    let reviews = 0;
    const initialFront = barrier();
    const repairingFront = barrier();
    let repairDone = false;
    let frontPrompt = "";
    let frontTree = "";
    const { runner, mother, start } = await fixture(t, async (req) => {
      if (req.stage === "review") return review(++reviews === 1 ? [issue("backend"), issue("frontend")] : []);
      if (req.stage === "backend" && reviews === 0) await initialFront.promise;
      if (req.stage === "backend" && reviews === 1) {
        if (repairParallelMode === "parallel") await repairingFront.promise;
        fs.appendFileSync(path.join(req.cwd, "index.ts"), "app.get('/api/items', handler);\n");
        fs.writeFileSync(path.join(req.cwd, "register.ts"), "// Legacy endpoint removed\n");
        fs.writeFileSync(path.join(req.cwd, "packages/shared/cursor.ts"), "export const cursor = 'v2';\n");
        fs.writeFileSync(path.join(req.cwd, "packages/shared/dirty.ts"), "backend edit\n");
        fs.writeFileSync(path.join(req.cwd, "packages/shared/request.ts"), "export type Request = { cursor: string };\n");
        fs.writeFileSync(path.join(req.cwd, "packages/shared/collision.ts"), "export type Page = { cursor: string };\n");
        repairDone = true;
      }
      if (req.stage === "frontend") {
        frontTree = req.cwd;
        if (reviews === 0) {
          assert.match(req.prompt, /API Mock.*严格校验/);
          fs.writeFileSync(path.join(req.cwd, "packages/shared/dirty.ts"), "frontend edit\n");
          fs.writeFileSync(path.join(req.cwd, "packages/shared/collision.ts"), "export type Page = { offset: number };\n");
          initialFront.resolve();
        } else {
          frontPrompt = req.prompt;
          if (repairParallelMode === "parallel") {
            assert.equal(repairDone, false);
            repairingFront.resolve();
          } else {
            assert.equal(repairDone, true);
            assert.match(frontPrompt, /app\.get.*\/api\/items/);
            assert.match(frontPrompt, /-server\.delete.*\/api\/legacy/);
            assert.match(frontPrompt, /对齐警告.*dirty\.ts/);
            const collisionWarning = frontPrompt.split("共享契约对齐警告：packages/shared/collision.ts")[1]
              ?.split("共享契约对齐警告：")[0] ?? "";
            assert.match(collisionWarning, /后端差异：\n[^\n]*cursor[^\n]*\n前端差异：\n[^\n]*offset/);
            assert.match(frontPrompt, /offset/);
            assert.match(fs.readFileSync(path.join(req.cwd, "packages/shared/cursor.ts"), "utf8"), /v2/);
            assert.match(fs.readFileSync(path.join(req.cwd, "packages/shared/request.ts"), "utf8"), /Request/);
          }
        }
      }
      return done;
    });
    const initial = await start(repairParallelMode === "parallel" ? { repairParallelMode } : {});
    const settled = await runner.waitForSettled(initial.runId, 8000);
    assert.equal(settled?.activeGate?.recommendedChoice, "summarize", JSON.stringify(settled?.activeGate));
    assert.match(frontPrompt, /contract-v1\.md/);
    assert.equal(fs.readFileSync(path.join(frontTree, "packages/shared/dirty.ts"), "utf8"), "frontend edit\n");
    assert.equal(fs.readFileSync(path.join(frontTree, "packages/shared/collision.ts"), "utf8"),
      "export type Page = { offset: number };\n");
    const inspected = await runner.inspectRun(initial.runId, mother.id);
    assert.equal(inspected.data?.contractPaths.length, 1);
    assert.equal(inspected.data?.backendSnapshotPaths.length, repairParallelMode === "parallel" ? 0 : 1);
    if (repairParallelMode === "serial_on_both") {
      assert.deepEqual(settled.contractMirrors?.map(({ status }) => status).sort(),
        ["mirrored", "mirrored", "skipped_dirty", "skipped_dirty"]);
      assert.match(fs.readFileSync(inspected.data!.backendSnapshotPaths[0]!, "utf8"), /export type Request/);
    }
    const summary = await runner.answerGate({ runId: initial.runId, gateId: settled.activeGate!.gateId,
      choice: "summarize", decidedBy: "human" });
    assert.equal(summary.ok, true);
    assert.equal((await runner.waitForSettled(initial.runId, 8000))?.status, "awaiting_final_review");
  });
}

test("all four sentinel triggers choose intervention independently and retain human mode", () => {
  const evolution = analyzeRoundEvolution([]);
  const common = { needsFix: true, gateMode: "bot-auto" as const, evolution, botAutoGateRoundsUsed: 0,
    maxBotAutoGateRounds: 0, maxBotInterventions: 3, botInterventionsUsed: 0, botInterventionAfterRound: 2 };
  for (const input of [
    { evolution: { ...evolution, stagnantRounds: 2 } },
    { hasPersistentBlocker: true },
    { evolution: { ...evolution, consecutiveRegressionRounds: 2 } },
    { autoRoundsUsed: 2 },
  ]) {
    const result = evaluateReviewGateAuthority({ ...common, ...input });
    assert.equal(result.authority, "project-bot");
    assert.equal(result.gateKind, "bot_intervention");
    assert.equal(evaluateReviewGateAuthority({ ...common, ...input, gateMode: "human" }).authority, "human");
  }
  assert.notEqual(evaluateReviewGateAuthority({ ...common, autoRoundsUsed: 1 }).gateKind, "bot_intervention");
  const exhausted = evaluateReviewGateAuthority({ ...common, hasPersistentBlocker: true, botInterventionsUsed: 3 });
  assert.equal(exhausted.gateKind, "bot_intervention");
  assert.equal(exhausted.mustEscalateToHuman, false);
});

test("an unchanged route registration still hands off edited request and response fields", async (t) => {
  let reviews = 0;
  let frontPrompt = "";
  const { runner, mother, start } = await fixture(t, async ({ stage, cwd, prompt }) => {
    if (stage === "review") return review(++reviews === 1 ? [issue("backend"), issue("frontend")] : []);
    if (stage === "backend" && reviews === 1) {
      const handler = path.join(cwd, "service/index.ts");
      fs.writeFileSync(handler, fs.readFileSync(handler, "utf8")
        .replaceAll("previousPageKey", "pageToken").replaceAll("previousResponseKey", "nextPageToken"));
      fs.writeFileSync(path.join(cwd, "packages/shared/a-padding.ts"), `// ${"x".repeat(10_000)}\n`);
    }
    if (stage === "frontend" && reviews === 1) frontPrompt = prompt;
    return done;
  });
  const initial = await start();
  assert.equal((await runner.waitForSettled(initial.runId, 8000))?.activeGate?.recommendedChoice, "summarize");
  const evidence = await runner.inspectRun(initial.runId, mother.id);
  const snapshot = fs.readFileSync(evidence.data!.backendSnapshotPaths[0]!, "utf8");
  assert.doesNotMatch(snapshot, /^[+-].*app\.post/m);
  for (const output of [snapshot, frontPrompt]) {
    assert.match(output, /\+.*pageToken: req\.body\.pageToken/);
    assert.match(output, /\+.*nextPageToken: options\.pageToken/);
  }
  assert.match(snapshot, /-.*previousPageKey/);
  assert.match(snapshot, /-.*previousResponseKey/);
});

test("mirror advances its previous copies, protects front edits and replays interrupted writes", async (t) => {
  const { runner, mother, source, start } = await fixture(t, async ({ stage }) => stage === "review" ? review([]) : done);
  assert.throws(() => workflowContractOptions(source, { repairParallelMode: "serial", sharedContractPaths: undefined,
    botInterventionAfterRound: undefined, maxBotInterventions: undefined }), /repairParallelMode/);
  fs.symlinkSync(path.dirname(source), path.join(source, "escape"));
  assert.throws(() => workflowContractOptions(source, { repairParallelMode: undefined, sharedContractPaths: ["escape"],
    botInterventionAfterRound: undefined, maxBotInterventions: undefined }), /符号链接/);
  assert.throws(() => workflowContractOptions(source, { repairParallelMode: undefined, sharedContractPaths: ["../escape"],
    botInterventionAfterRound: undefined, maxBotInterventions: undefined }), /相对路径/);
  const initial = await start();
  const state = (await runner.waitForSettled(initial.runId, 8000))!;
  const inspected = await runner.inspectRun(state.runId, mother.id);
  const runDir = path.dirname(inspected.data!.runYamlPath);
  const backend = (name: string) => path.join(state.worktrees.backend!.path, "packages/shared", name);
  const frontend = (name: string) => path.join(state.worktrees.frontend!.path, "packages/shared", name);
  const signal = new AbortController().signal;
  state.currentRound = 1;
  fs.writeFileSync(backend("cursor.ts"), "v2\n");
  fs.writeFileSync(backend("dirty.ts"), "backend edits\n");
  fs.writeFileSync(frontend("dirty.ts"), "frontend edits\n");
  fs.symlinkSync(path.join(source, "index.ts"), backend("unsafe.ts"));
  const intent = path.join(runDir, "test-mirror-intent-r1.json");
  const first = await mirrorCleanSharedContracts(state, signal, intent);
  assert.deepEqual(first.map(({ path: name, status }) => [path.basename(name), status]), [
    ["cursor.ts", "mirrored"], ["dirty.ts", "skipped_dirty"], ["unsafe.ts", "skipped_unsafe"],
  ]);
  assert.equal(fs.readFileSync(frontend("cursor.ts"), "utf8"), "v2\n");
  assert.deepEqual(await mirrorCleanSharedContracts(state, signal, intent), first);
  state.contractMirrors = first;
  state.currentRound = 2;
  fs.writeFileSync(backend("cursor.ts"), "v3\n");
  const second = await mirrorCleanSharedContracts(state, signal, path.join(runDir, "test-mirror-intent-r2.json"));
  assert.equal(second[0]?.status, "mirrored");
  assert.equal(fs.readFileSync(frontend("cursor.ts"), "utf8"), "v3\n");
  assert.equal(fs.readFileSync(frontend("dirty.ts"), "utf8"), "frontend edits\n");
  assert.equal(fs.existsSync(frontend("unsafe.ts")), false);
  state.contractMirrors.push(...second);
  state.currentRound = 3;
  fs.writeFileSync(frontend("cursor.ts"), "independent change\n");
  fs.writeFileSync(backend("cursor.ts"), "v4\n");
  const third = await mirrorCleanSharedContracts(state, signal, path.join(runDir, "test-mirror-intent-r3.json"));
  assert.equal(third[0]?.status, "skipped_dirty");
  assert.equal(fs.readFileSync(frontend("cursor.ts"), "utf8"), "independent change\n");
});

test("contract revision and backend completion survive a restart during serial handoff", async (t) => {
  const frontEntered = barrier();
  const releaseFront = barrier();
  let researchCalls = 0;
  let backendCalls = 0;
  let frontCalls = 0;
  let reviews = 0;
  const { runner, start, deps, mother } = await fixture(t, async ({ stage, cwd, prompt }) => {
    if (stage === "review") return review(++reviews === 1 ? [{ ...issue("backend"), owner: "contract" }] : []);
    if (stage === "research") return { ok: true, text: `Contract v${++researchCalls}` };
    if (stage === "backend" && ++backendCalls === 2) fs.writeFileSync(path.join(cwd, "packages/shared/cursor.ts"), "v2\n");
    if (stage === "frontend" && ++frontCalls >= 2) {
      assert.match(prompt, /contract-v2\.md/);
      assert.match(prompt, /backend-contract-snapshot-r1\.md/);
      if (frontCalls === 2) {
        frontEntered.resolve();
        await releaseFront.promise;
      }
    }
    return done;
  });
  const initial = await start();
  await Promise.race([frontEntered.promise, setTimeout(3000).then(() => { throw new Error("No serial handoff"); })]);
  assert.equal((await runner.pauseRun(initial.runId, "simulate interrupted frontend repair")).ok, true);
  releaseFront.resolve();
  const recovered = new WorkflowRunner(deps);
  t.after(() => recovered.dispose());
  assert.equal((await recovered.resumeRun(initial.runId)).ok, true);
  const final = await recovered.waitForSettled(initial.runId, 8000);
  assert.equal(final?.activeGate?.recommendedChoice, "summarize");
  assert.equal(researchCalls, 2);
  assert.equal(backendCalls, 2);
  assert.equal(frontCalls, 3);
  const evidence = await recovered.inspectRun(initial.runId, mother.id);
  assert.deepEqual(evidence.data?.contractPaths.map((file) => path.basename(file)), ["contract-v1.md", "contract-v2.md"]);
  assert.equal(evidence.data?.backendSnapshotPaths.length, 1);
  assert.equal(final?.contractMirrors?.length, 1);
});

test("quiet intervention preserves direct-edit verification and fuses on stagnant reviews", async (t) => {
  const prompts: string[] = [];
  let devs = 0;
  const { runner, mother, source, wakes, notices, start, deps } = await fixture(t, async (req) => {
    if (req.stage === "review") {
      prompts.push(req.prompt);
      return review([{ ...issue("backend", `backend/api.ts:${prompts.length}`), problem: `Blocker wording ${prompts.length}` }]);
    }
    if (req.stage === "backend") devs++;
    return done;
  });
  const initial = await start({ skipFrontend: true, maxRounds: 4, botInterventionAfterRound: 50, maxConsecutiveStagnantBotInterventions: 3 });
  let state = (await runner.waitForSettled(initial.runId, 8000))!;
  let gate = state.activeGate!;
  assert.equal(gate.gateKind, "bot_intervention");
  assert.deepEqual(gate.interventionTriggers, ["persistent_blocker"]);
  assert.equal(gate.humanOnly, false);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]?.quiet, true);
  assert.equal(notices.length, 0);
  const treePath = state.worktrees.backend!.path;
  fs.symlinkSync(path.join(source, "index.ts"), path.join(treePath, "unsafe-link"));
  const inspected = await runner.inspectRun(initial.runId, mother.id);
  assert.equal(inspected.data?.reviews.length, 2);
  assert.equal(inspected.data?.worktrees.frontend, null);
  assert.doesNotMatch(inspected.data!.worktrees.backend!.diffExcerpt, /const version/);
  assert.equal(inspected.data?.contractPaths.length, 1);
  assert.equal(inspected.data?.stages.length, 5);
  assert.deepEqual(inspected.data?.longTasks, []);
  const ledger = inspected.data!.runYamlPath;
  const original = fs.readFileSync(ledger, "utf8");
  assert.equal((await runner.inspectRun(initial.runId, "wrong-room")).statusCode, 403);
  const restarted = new WorkflowRunner(deps);
  t.after(() => restarted.dispose());
  assert.equal(restarted.getRun(initial.runId)?.activeGate?.gateId, gate.gateId);
  assert.equal(restarted.getRun(initial.runId)?.operationalCounters?.botInterventionsUsed, 0);
  const result = await executeWorkflowTool(deps.kernel, mother.id, { action: "inspect", runId: initial.runId }, runner.createToolHost());
  assert.match(result.text, /persistentBlockers/);
  assert.equal(fs.readFileSync(ledger, "utf8"), original);
  assert.equal(runner.getRun(initial.runId)?.revision, state.revision);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const reason = `Root-cause evidence attempt ${attempt}.`;
    const decision = { runId: initial.runId, gateId: gate.gateId, choice: "re-review" as const,
      decidedBy: "project-bot" as const, reason };
    const prepared = await runner.answerGate({ ...decision, interventionEdits: [replacement(attempt, attempt + 1)], interventionTests });
    assert.equal(prepared.statusCode, 202, prepared.message);
    assert.equal(prepared.run?.status, "waiting_gate");
    assert.equal(prepared.run?.operationalCounters?.botInterventionsUsed, attempt - 1);
    if (attempt === 1) {
      const premature = await runner.answerGate({ ...decision, choice: "summarize" });
      assert.equal(premature.statusCode, 409);
      assert.match(premature.message, /re-review/);
    }
    const accepted = attempt === 1
      ? await executeWorkflowTool(deps.kernel, mother.id, { action: "answer_gate", ...decision, decidedBy: "human" }, runner.createToolHost())
      : await runner.answerGate(decision);
    assert.equal(accepted.ok, true);
    assert.equal((await runner.answerGate(decision)).statusCode, 409);
    state = (await runner.waitForSettled(initial.runId, 8000))!;
    gate = state.activeGate!;
    assert.ok(prompts.at(-1)?.includes(reason));
    assert.match(prompts.at(-1)!, /index\.ts/);
    assert.equal(state.operationalCounters?.botInterventionsUsed, attempt);
    assert.equal(gate.humanOnly, false);
    assert.equal(state.operationalCounters?.consecutiveStagnantBotInterventions, attempt);
    assert.equal(devs, 2);
  }
  assert.equal(gate.authority?.convergenceFuseReason, "max_consecutive_stagnant_bot_interventions");
  assert.equal(notices.length, 0);
  assert.equal(wakes.length, 4);
  assert.equal(fs.readFileSync(path.join(source, "index.ts"), "utf8"), "const version = 1;\n");
  assert.match(fs.readFileSync(path.join(treePath, "index.ts"), "utf8"), /version = 4/);
  assert.equal((await runner.answerGate({ runId: initial.runId, gateId: gate.gateId,
    choice: "re-review", decidedBy: "project-bot", reason: "fourth" })).statusCode, 409);
});

test("the second automatic repair triggers quiet diagnosis, then successful review reaches final review", async (t) => {
  let reviews = 0;
  const { runner, start, notices, wakes } = await fixture(t, async ({ stage }) => {
    if (stage !== "review") return done;
    reviews += 1;
    return review(reviews > 3 ? [] : [issue("backend", `backend/contract-${reviews}.ts:1`)]);
  });
  const initial = await start({ skipFrontend: true });
  const diagnosis = (await runner.waitForSettled(initial.runId, 8000))!;
  assert.equal(diagnosis.autoRoundsUsed, 2);
  assert.equal(diagnosis.currentRound, 2);
  assert.equal(diagnosis.activeGate?.gateKind, "bot_intervention");
  assert.ok(diagnosis.activeGate?.interventionTriggers?.includes("auto_round_threshold"));
  const reason = "Root cause: contract version mismatch. Independent review to confirm resolution.";
  const decision = await runner.answerGate({ runId: initial.runId, gateId: diagnosis.activeGate!.gateId,
    choice: "instruct-backend", decidedBy: "project-bot", reason });
  assert.equal(decision.ok, true);
  const pass = (await runner.waitForSettled(initial.runId, 8000))!;
  assert.equal(pass.activeGate?.recommendedChoice, "summarize");
  assert.deepEqual(wakes.map(({ quiet }) => quiet), [true, true]);
  assert.equal(notices.length, 0);
  assert.equal((await runner.answerGate({ runId: initial.runId, gateId: pass.activeGate!.gateId,
    choice: "summarize", decidedBy: "project-bot", reason: "Independent review confirmed all core blockers are resolved." })).ok, true);
  const final = await runner.waitForSettled(initial.runId, 8000);
  assert.equal(final?.status, "awaiting_final_review");
  assert.match(final?.rootCauseReport ?? "", /contract version mismatch/);
  assert.equal(notices.length, 1);
});

test("a failed backend repair prevents the serial frontend repair and handoff artifact", async (t) => {
  let reviewed = false;
  let frontCalls = 0;
  const { runner, mother, start } = await fixture(t, async ({ stage }) => {
    if (stage === "review") {
      reviewed = true;
      return review([issue("backend"), issue("frontend")]);
    }
    if (stage === "frontend") frontCalls++;
    if (stage === "backend" && reviewed) return { ok: false, text: "", error: "backend repair failed" };
    return done;
  });
  const initial = await start();
  const settled = await runner.waitForSettled(initial.runId, 8000);
  assert.equal(settled?.activeGate?.failedStage, "backend");
  assert.equal(frontCalls, 1);
  assert.deepEqual((await runner.inspectRun(initial.runId, mother.id)).data?.backendSnapshotPaths, []);
});

for (const choice of ["escalate", "summarize", "re-review", "stop", "unsafe_edit"] as const) {
  test(`manual intervention waits for the previous writer and handles ${choice}`, async (t) => {
    const entered = barrier();
    const canceled = barrier();
    const release = barrier();
    let reviewPrompt = "";
    const { runner, start, notices } = await fixture(t, async (request) => {
      if (request.stage === "backend") {
        request.signal.addEventListener("abort", () => canceled.resolve(), { once: true });
        entered.resolve();
        await release.promise;
      }
      if (request.stage === "review") {
        reviewPrompt = request.prompt;
        return review([]);
      }
      return done;
    });
    const initial = await start({ skipFrontend: true });
    await entered.promise;
    const pending = runner.pauseForIntervention(initial.runId, "Diagnose before another writer starts");
    await canceled.promise;
    assert.equal(runner.getRun(initial.runId)?.status, "paused");
    assert.equal(runner.getRun(initial.runId)?.activeGate, null);
    release.resolve();
    const paused = await pending;
    const gate = paused.run!.activeGate!;
    assert.deepEqual(gate.interventionTriggers, ["manual_pause"]);
    if (choice === "summarize" || choice === "re-review") {
      assert.ok(gate.openedWorkspaceFingerprint);
      assert.equal(gate.authority?.allowedBotChoices.includes("summarize"), false);
      assert.ok(gate.authority?.allowedBotChoices.includes("re-review"));
    }
    assert.equal((await runner.resumeRun(initial.runId)).statusCode, 409);
    assert.equal(notices.length, 0);
    const result = await runner.answerGate({ runId: initial.runId, gateId: gate.gateId,
      choice: choice === "unsafe_edit" ? "re-review" : choice, decidedBy: "project-bot",
      reason: "Root cause and verified boundary", ...(choice === "unsafe_edit" ? {
        interventionEdits: [{ role: "backend", file: "../index.ts", before: "version = 1", after: "version = 2" }],
      } : {}) });
    const state = runner.getRun(initial.runId)!;
    assert.equal(state.operationalCounters?.botInterventionsUsed, choice === "re-review" ? 1 : 0);
    if (choice === "stop") {
      assert.equal(result.ok, true);
      assert.equal(state.status, "stopped");
    } else if (choice === "summarize") {
      assert.equal(result.statusCode, 409);
      assert.equal(state.activeGate?.humanOnly, false);
      assert.equal(state.activeGate?.gateId, gate.gateId);
    } else if (choice === "re-review") {
      assert.equal(result.statusCode, 200, result.message);
      const reviewed = await runner.waitForSettled(initial.runId, 8000);
      assert.equal(reviewed?.reviews.at(-1)?.round, 1);
      assert.match(reviewPrompt, /独立代码审阅.*只读/);
    } else {
      assert.equal(result.statusCode, choice === "escalate" ? 200 : 403);
      assert.equal(state.activeGate?.humanOnly, true);
      assert.ok(state.activeGate?.rootCauseReport);
      assert.equal((await runner.answerGate({ runId: initial.runId, gateId: gate.gateId,
        choice: "stop", decidedBy: "human" })).statusCode, 409);
      if (choice === "unsafe_edit") {
        const human = state.activeGate!;
        assert.equal(human.rejectedBotAnswers?.[0]?.wait, gate.gateId);
        assert.equal(state.botInterventions?.[0]?.choice, undefined);
        assert.equal(state.botInterventions?.[1]?.gateId, human.gateId);
        const decision = { runId: initial.runId, gateId: human.gateId, choice: "re-review" as const,
          decidedBy: "human" as const, reason: "Owner verified takeover evidence" };
        const prepared = await runner.answerGate({ ...decision, interventionEdits: [replacement(1, 2)], interventionTests });
        assert.equal(prepared.statusCode, 202, prepared.message);
        assert.equal((await runner.answerGate(decision)).statusCode, 200);
        const next = await runner.waitForSettled(initial.runId, 8000);
        assert.match(reviewPrompt, /Owner verified takeover evidence/);
        assert.doesNotMatch(reviewPrompt, /Root cause and verified boundary/);
        assert.equal(next?.botInterventions?.[0]?.reviewResult, undefined);
        assert.deepEqual(next?.botInterventions?.[1]?.changedFiles, { backend: ["index.ts"], frontend: [] });
        assert.equal(next?.botInterventions?.[1]?.reviewResult?.verdict, "PASS");
      }
    }
  });
}

for (const edit of ["none", "after-pause", "before-pause"] as const) {
  test(`manual pause with a current review checks the reviewed worktree (${edit})`, async (t) => {
    const { runner, start } = await fixture(t, async ({ stage }) => stage === "review" ? review([]) : done);
    const pauseRequested = barrier();
    let pause: ReturnType<WorkflowRunner["pauseForIntervention"]> | undefined;
    const unsubscribe = runner.subscribe(({ event }) => {
      if (event.type !== "workflow_review_recorded" || event.review.round !== 0) return;
      if (edit === "before-pause") {
        const tree = runner.getRun(event.runId)!.worktrees.backend!.path;
        fs.appendFileSync(path.join(tree, "index.ts"), "// after independent review\n");
      }
      pause = runner.pauseForIntervention(event.runId, "Review evidence is ready for diagnosis");
      pauseRequested.resolve();
    });
    t.after(unsubscribe);
    const { runId } = await start({ skipFrontend: true });
    await pauseRequested.promise;
    const result = (await pause)!;
    assert.equal(result.statusCode, 200);
    const gate = result.run?.activeGate;
    assert.ok(gate?.openedWorkspaceFingerprint);
    assert.equal(gate.authority?.allowedBotChoices.includes("summarize"), edit !== "before-pause");
    if (edit === "after-pause") {
      fs.appendFileSync(path.join(result.run!.worktrees.backend!.path, "index.ts"), "// after pause\n");
    }
    const input = { runId, gateId: gate.gateId, decidedBy: "project-bot" as const,
      reason: "Independent review and completed checks support final review." };
    const summarize = await runner.answerGate({ ...input, choice: "summarize" });
    if (edit === "none") {
      assert.equal(summarize.statusCode, 200, summarize.message);
      const final = await runner.waitForSettled(runId, 8000);
      assert.equal(final?.status, "awaiting_final_review");
      assert.equal(final.finalReview.botSignoff?.summary, input.reason);
      return;
    }
    assert.equal(summarize.statusCode, 409);
    assert.match(summarize.message, /re-review/);
    assert.equal(runner.getRun(runId)?.finalReview.botSignoff, undefined);
    const rereview = await runner.answerGate({ ...input, choice: "re-review" });
    assert.equal(rereview.statusCode, 200, rereview.message);
    const reviewed = await runner.waitForSettled(runId, 8000);
    assert.equal(reviewed?.reviews.at(-1)?.round, 1);
  });
}

test("manual pause cannot reopen a gate after a concurrent stop during fingerprint capture", async (t) => {
  const writer = barrier();
  const writerRelease = barrier();
  const entered = barrier();
  const release = barrier();
  const { runner, start, wakes } = await fixture(t, async ({ stage }) => {
    if (stage === "backend") {
      writer.resolve();
      await writerRelease.promise;
    }
    return done;
  });
  const { runId } = await start({ skipFrontend: true });
  await writer.promise;
  const capture = runner as unknown as { captureWorkspaceFingerprint: (run: WorkflowRunState) => Promise<string | undefined> };
  const original = capture.captureWorkspaceFingerprint.bind(runner);
  t.mock.method(capture, "captureWorkspaceFingerprint", async (run: WorkflowRunState) => {
    entered.resolve();
    await release.promise;
    return original(run);
  });
  const pending = runner.pauseForIntervention(runId, "Wait for the worktree fingerprint");
  writerRelease.resolve();
  try {
    assert.equal(await Promise.race([entered.promise.then(() => "capture"), pending.then(() => "finished")]), "capture");
    assert.equal((await runner.stopRun(runId, "Owner stopped during capture")).statusCode, 200);
  } finally {
    release.resolve();
  }
  const outcome = await pending;
  assert.equal(outcome?.statusCode, 409);
  assert.equal(runner.getRun(runId)?.status, "stopped");
  assert.equal(runner.getRun(runId)?.activeGate, null);
  assert.equal(wakes.length, 0);
});

test("room wake waits for settlement, skips stale gates and deduplicates delivery", async () => {
  const busy = barrier();
  let settlement: Promise<void> | undefined = busy.promise;
  const active = new Set(["closed", "live"]);
  const called: string[] = [];
  const delivered = barrier();
  const queue = new WorkflowGateWakeQueue({
    getSettlement: () => settlement,
    isActive: ({ gate }) => active.has(gate.gateId),
    deliver: async ({ gate }) => { called.push(gate.gateId); delivered.resolve(); },
    onError: (_entry, error) => assert.fail(String(error)),
  });
  const wake = (gateId: string): PendingGateWake => ({
    runId: `run-${gateId}`, projectRoomId: "one-room", quiet: true, prompt: "diagnosis",
    gate: { gateId } as WorkflowGateState,
  });
  queue.enqueue(wake("closed"));
  queue.enqueue(wake("live"));
  queue.enqueue(wake("live"));
  await setImmediate();
  assert.deepEqual(called, []);
  active.delete("closed");
  settlement = undefined;
  busy.resolve();
  await Promise.race([delivered.promise, setTimeout(1000).then(() => { throw new Error("No live wake"); })]);
  queue.enqueue(wake("live"));
  assert.deepEqual(called, ["live"]);
});

for (const outcome of ["transient", "exhausted", "takeover"] as const) {
  test(`gate wake retries safely after ${outcome} delivery failure`, async () => {
    const finished = barrier();
    let active = true;
    let attempts = 0;
    let failures = 0;
    const item: PendingGateWake = { runId: "one", projectRoomId: "room", prompt: "", quiet: true,
      gate: { gateId: "open" } as WorkflowGateState };
    const queue = new WorkflowGateWakeQueue({
      getSettlement: () => undefined,
      isActive: () => active,
      deliver: async () => {
        attempts++;
        if (outcome !== "transient" || attempts === 1) throw new Error("Diagnostic unavailable");
        finished.resolve();
      },
      onError: () => { failures++; active = false; finished.resolve(); },
      retryDelay: async () => {
        if (outcome === "takeover") {
          active = false;
          finished.resolve();
        }
      },
    });
    queue.enqueue(item);
    queue.enqueue(item);
    await finished.promise;
    await setImmediate();
    queue.enqueue(item);
    assert.equal(attempts, { transient: 2, exhausted: 3, takeover: 1 }[outcome]);
    assert.equal(failures, outcome === "exhausted" ? 1 : 0);
  });
}

test("exhausted silent diagnosis stops and preserves evidence without an artificial human gate", async (t) => {
  const { runner, start, notices } = await fixture(t, async ({ stage }) =>
    stage === "review" ? review([issue("backend")]) : done);
  const run = await start({ skipFrontend: true });
  const settled = (await runner.waitForSettled(run.runId, 8000))!;
  const gate = settled.activeGate!;
  assert.equal(gate.gateKind, "bot_intervention");
  assert.equal(gate.humanOnly, false);
  assert.equal(notices.length, 0);
  await Promise.all([
    runner.recordGateWakeFailure(run.runId, gate.gateId),
    runner.recordGateWakeFailure(run.runId, gate.gateId),
  ]);
  const stopped = runner.getRun(run.runId)!;
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.activeGate, null);
  assert.match(stopped.rootCauseReport ?? "", /重试耗尽/);
  assert.equal(stopped.operationalCounters?.botInterventionsUsed, 0);
  assert.equal(notices.length, 0);
});

test("isolated diagnosis does not try an alternate API or accept resolver fallback", async () => {
  for (const [selected, resolved] of [["claude-cli", "claude-cli"], ["gemini-cli", "openai-compatible"]]) {
    const requested: unknown[] = [];
    let enumerated = false;
    const fake = {
      kernel: { getRoom: () => ({ preferredLlm: { mode: selected, model: "selected-model" } }) },
      resolveTurnLlmConfig: async (room: string, override: unknown) => {
        requested.push([room, override]);
        return { mode: resolved, model: "selected-model", apiKey: "dummy", baseUrl: "https://invalid.example" };
      },
      getModulesPublicState: () => { enumerated = true; return [{ enabled: true, id: "openai-compatible" }]; },
    } as unknown as ChatSopEngine;
    await assert.rejects(ChatSopEngine.prototype.decideWorkflowGate.call(
      fake, "authorized-room", "private project diff", ".", new AbortController().signal,
    ), /项目房间/);
    assert.deepEqual(requested, [["authorized-room", undefined]]);
    assert.equal(enumerated, false);
  }
});

test("direct review requires passing test evidence from this gate and the exact changed files", async (t) => {
  const verifying = barrier();
  const release = barrier();
  let checks = 0;
  let reviewPrompt = "";
  const { runner, start } = await fixture(t, async ({ stage, cwd, prompt }) => {
    if (stage === "backend") fs.writeFileSync(path.join(cwd, "existing.ts"), "pre-existing development changes");
    if (stage === "review") {
      reviewPrompt = prompt;
      return review([issue("backend")]);
    }
    return done;
  }, { runInterventionTests: async ({ cwd, testFiles }) => {
    assert.deepEqual(testFiles, ["contract.test.js"]);
    assert.match(fs.readFileSync(path.join(cwd, "index.ts"), "utf8"), /version = 2/);
    if (++checks === 1) return 0;
    verifying.resolve();
    await release.promise;
    return 2;
  } });
  const run = await start({ skipFrontend: true });
  const ready = (await runner.waitForSettled(run.runId, 8000))!;
  const request = { runId: run.runId, gateId: ready.activeGate!.gateId, choice: "re-review" as const,
    decidedBy: "project-bot" as const, reason: "Repair evidence" };
  const prepare = () => runner.answerGate({ ...request, interventionEdits: [replacement(1, 2)], interventionTests });
  assert.equal((await runner.answerGate(request)).statusCode, 409);
  assert.equal((await runner.answerGate({ ...request, interventionEdits: [], interventionTests })).statusCode, 409);
  assert.equal((await prepare()).statusCode, 409);
  assert.match(fs.readFileSync(path.join(ready.worktrees.backend!.path, "index.ts"), "utf8"), /version = 1/);
  assert.equal(runner.getRun(run.runId)?.botInterventions?.at(-1)?.verification?.status, "failed");
  assert.equal((await runner.answerGate(request)).statusCode, 409);
  const pending = prepare();
  await verifying.promise;
  assert.equal((await runner.answerGate(request)).statusCode, 409);
  assert.equal(runner.getRun(run.runId)?.operationalCounters?.botInterventionsUsed, 0);
  release.resolve();
  assert.equal((await pending).statusCode, 202);
  assert.equal((await prepare()).statusCode, 409);
  const index = path.join(ready.worktrees.backend!.path, "index.ts");
  fs.appendFileSync(index, "// stale receipt\n");
  assert.equal((await runner.answerGate(request)).statusCode, 409);
  fs.writeFileSync(index, "const version = 2;\n");
  const testPath = path.join(ready.worktrees.backend!.path, "contract.test.js");
  const originalTest = fs.readFileSync(testPath);
  fs.appendFileSync(testPath, "// test changed since verification\n");
  assert.equal((await runner.answerGate(request)).statusCode, 409);
  fs.writeFileSync(testPath, originalTest);
  assert.equal((await runner.answerGate(request)).statusCode, 200);
  assert.equal((await runner.answerGate(request)).statusCode, 409);
  const recorded = (await runner.waitForSettled(run.runId, 8000))!;
  assert.equal(recorded.operationalCounters?.botInterventionsUsed, 1);
  assert.deepEqual(recorded.botInterventions?.[0]?.changedFiles, { backend: ["index.ts"], frontend: [] });
  assert.match(reviewPrompt, /"testsPassed":2/);
});

for (const crash of ["partial write", "during tests", "external edit", "missing journal"] as const) {
  test(`interrupted direct verification recovers before wake and gate decisions (${crash})`, async (t) => {
    const entered = barrier();
    const release = barrier();
    let frontCalls = 0;
    let passedReview = false;
    const { runner, start, deps, wakes, notices } = await fixture(t, async ({ stage }) => {
      if (stage === "frontend") frontCalls++;
      if (stage === "review") return review(passedReview ? [] : [issue("backend")]);
      return done;
    }, { runInterventionTests: async () => {
      entered.resolve();
      await release.promise;
      return 0;
    } });
    const initial = await start({ botInterventionAfterRound: 1 });
    const ready = (await runner.waitForSettled(initial.runId, 8000))!;
    const gateId = ready.activeGate!.gateId;
    assert.equal(ready.activeGate?.gateKind, "bot_intervention");
    const runId = initial.runId;
    const ledger = new WorkflowRunStore(deps.dataDir).getRunFilePath(ready.projectSlug, runId);
    const journal = path.join(path.dirname(ledger), "intervention-rollback.json");
    const indexFile = path.join(ready.worktrees.backend!.path, "index.ts");
    const sharedFile = path.join(ready.worktrees.backend!.path, "packages/shared/cursor.ts");
    let partialImage: { ledger: Buffer; journal: Buffer; index: Buffer; shared: Buffer } | undefined;
    const rename = fs.renameSync;
    const watchWrite = crash === "partial write" && t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      if (to === indexFile && !partialImage) {
        partialImage = { ledger: fs.readFileSync(ledger), journal: fs.readFileSync(journal),
          index: fs.readFileSync(indexFile), shared: fs.readFileSync(sharedFile) };
      }
    });
    const prepare = runner.answerGate({ runId, gateId, choice: "re-review", decidedBy: "project-bot", reason: "Fix the contract",
      interventionEdits: [replacement(1, 2), { role: "backend", file: "packages/shared/cursor.ts", before: "'v1'", after: "'v2'" }],
      interventionTests,
    });
    const reachedTests = await Promise.race([entered.promise.then(() => true), prepare.then(() => false)]);
    assert.equal(reachedTests, true);
    if (watchWrite) {
      watchWrite.mock.restore();
      assert.ok(partialImage);
      assert.match(partialImage.shared.toString(), /'v1'/);
    }
    // Recover from the on-disk transaction image without leaving the original runner active.
    const interrupted = partialImage?.ledger ?? fs.readFileSync(ledger);
    const originalJournal = partialImage?.journal ?? fs.readFileSync(journal);
    const stagedIndex = partialImage?.index ?? fs.readFileSync(indexFile);
    const stagedShared = partialImage?.shared ?? fs.readFileSync(sharedFile);
    assert.equal(fs.statSync(journal).mode & 0o777, 0o600);
    assert.match(interrupted.toString(), /status: running/);
    assert.match(fs.readFileSync(indexFile, "utf8"), /version = 2/);
    assert.match(fs.readFileSync(sharedFile, "utf8"), /'v2'/);
    release.resolve();
    assert.equal((await prepare).statusCode, 409);
    assert.equal(fs.existsSync(journal), false);
    runner.dispose();
    fs.writeFileSync(ledger, interrupted);
    if (crash !== "missing journal") fs.writeFileSync(journal, originalJournal, { mode: 0o600 });
    fs.writeFileSync(indexFile, crash === "external edit" ? "const version = 7;\n" : stagedIndex);
    fs.writeFileSync(sharedFile, stagedShared);
    wakes.length = 0;
    notices.length = 0;
    const recovered = new WorkflowRunner(deps);
    t.after(() => recovered.dispose());
    recovered.recoverGateWakes();
    await setImmediate();
    const reopened = recovered.getRun(runId)!;
    const receipt = reopened.botInterventions?.find((record) => record.gateId === gateId)?.verification;
    assert.equal(reopened.operationalCounters?.botInterventionsUsed, 0);
    assert.equal(frontCalls, 1);
    if (crash === "external edit" || crash === "missing journal") {
      assert.equal(wakes.length, 0);
      assert.equal(notices.length, 1);
      assert.equal(reopened.activeGate?.humanOnly, true);
      assert.notEqual(reopened.activeGate?.gateId, gateId);
      assert.equal(receipt?.status, "recovery_required");
      assert.match(reopened.activeGate?.rootCauseReport ?? "", /backend\/index\.ts/);
      const answer = { runId, gateId: reopened.activeGate!.gateId, choice: "instruct-frontend" as const,
        decidedBy: "human" as const, reason: "Continue with frontend" };
      assert.equal((await recovered.answerGate({ ...answer, gateId, decidedBy: "project-bot" })).statusCode, 409);
      assert.equal((await recovered.answerGate(answer)).statusCode, 409);
      assert.equal(frontCalls, 1);
      assert.equal(fs.readFileSync(indexFile, "utf8"), crash === "external edit" ? "const version = 7;\n" : "const version = 2;\n");
      if (crash === "external edit") {
        assert.match(fs.readFileSync(sharedFile, "utf8"), /'v1'/);
        fs.writeFileSync(indexFile, "const version = 2;\n");
        passedReview = true;
        assert.equal((await recovered.answerGate(answer)).statusCode, 200);
        assert.equal((await recovered.answerGate(answer)).statusCode, 409);
        await recovered.waitForSettled(runId, 8000);
        assert.match(fs.readFileSync(indexFile, "utf8"), /version = 1/);
        assert.equal(fs.existsSync(journal), false);
        assert.equal(frontCalls, 2);
      }
    } else {
      assert.equal(receipt?.status, "failed");
      assert.equal(reopened.activeGate?.gateId, gateId);
      assert.equal(wakes.length, 1);
      assert.equal(notices.length, 0);
      assert.match(fs.readFileSync(indexFile, "utf8"), /version = 1/);
      assert.match(fs.readFileSync(sharedFile, "utf8"), /'v1'/);
      assert.equal(fs.existsSync(journal), false);
    }
    assert.equal(recovered.getRun(runId)?.operationalCounters?.botInterventionsUsed, 0);
  });
}

test("handoff rejects managed writers during snapshot and mirror and then starts frontend", async (t) => {
  let reviews = 0;
  let frontCalls = 0;
  const snapshot = barrier();
  const allowSnapshot = barrier();
  const mirror = barrier();
  const allowMirror = barrier();
  const { runner, start } = await fixture(t, async ({ stage }) => {
    if (stage === "frontend") frontCalls++;
    if (stage === "review") return review(++reviews === 1 ? [issue("backend"), issue("frontend")] : []);
    return done;
  }, {
    materializeContractSnapshot: async (...args) => {
      snapshot.resolve();
      await allowSnapshot.promise;
      return materializeContractSnapshot(...args);
    },
    mirrorCleanSharedContracts: async (...args) => {
      mirror.resolve();
      await allowMirror.promise;
      return mirrorCleanSharedContracts(...args);
    },
    launchLongTask: async () => assert.fail("managed writer must not start during the handoff"),
  });
  const run = await start();
  const tryWriter = () => runner.launchLongTask({ runId: run.runId, stage: "backend", command: "true", forceDetached: true });
  await snapshot.promise;
  assert.equal((await tryWriter()).statusCode, 409);
  assert.equal(frontCalls, 1);
  allowSnapshot.resolve();
  await mirror.promise;
  assert.equal((await tryWriter()).statusCode, 409);
  assert.equal(frontCalls, 1);
  allowMirror.resolve();
  const complete = await runner.waitForSettled(run.runId, 8000);
  assert.equal(complete?.activeGate?.recommendedChoice, "summarize");
  assert.equal(frontCalls, 2);
});

test("custom denied paths are excluded from diagnosis, snapshot, mirrors, and prompts", async (t) => {
  let reviews = 0;
  let frontendPrompt = "";
  let reviewPrompt = "";
  const rules = ["**/dirty.ts"];
  const engine = { authManager: { getPolicy: () => ({ deniedPaths: rules }) } } as unknown as ChatSopEngine;
  const { runner, start, source, mother, wakes } = await fixture(t, async ({ stage, cwd, prompt }) => {
    if (stage === "backend" && reviews === 1) {
      rules.push(path.join(cwd, "packages/shared/blocked-untracked.ts"));
      fs.writeFileSync(path.join(cwd, "packages/shared/cursor.ts"), "private tracked marker");
      fs.writeFileSync(path.join(cwd, "packages/shared/dirty.ts"), "private mirror marker");
      fs.writeFileSync(path.join(cwd, "packages/shared/blocked-untracked.ts"), "private untracked marker");
      fs.writeFileSync(path.join(cwd, "packages/shared/visible.ts"), "public contract marker");
      return { ok: true, text: "private untracked marker" };
    }
    if (stage === "frontend" && reviews === 0) {
      fs.writeFileSync(path.join(cwd, "packages/shared/dirty.ts"), "frontend private mirror marker");
    }
    if (stage === "frontend" && reviews === 1) frontendPrompt = prompt;
    if (stage === "review") {
      reviewPrompt = prompt;
      return review(++reviews === 1 ? [issue("backend"), issue("frontend")] : []);
    }
    return done;
  }, { engine, autoResumeInterruptedRuns: false });
  rules.push(path.join(source, "packages/shared/cursor.ts"));
  const run = await start();
  const complete = (await runner.waitForSettled(run.runId, 8000))!;
  const inspected = (await runner.inspectRun(run.runId, mother.id)).data!;
  const banned = /private (?:tracked|mirror|untracked) marker|cursor\.ts|dirty\.ts|blocked-untracked\.ts/;
  assert.doesNotMatch(JSON.stringify(inspected), banned);
  assert.doesNotMatch(frontendPrompt, banned);
  assert.doesNotMatch(reviewPrompt, banned);
  assert.doesNotMatch(wakes.at(-1)?.prompt ?? "", banned);
  assert.doesNotMatch(fs.readFileSync(inspected.backendSnapshotPaths[0]!, "utf8"), banned);
  assert.match(inspected.worktrees.backend!.diffExcerpt, /public contract marker/);
  assert.match(frontendPrompt, /public contract marker/);
  assert.deepEqual(complete.contractMirrors?.map(({ path: file }) => file), ["packages/shared/visible.ts"]);
  assert.equal(fs.existsSync(path.join(complete.worktrees.frontend!.path, "packages/shared/blocked-untracked.ts")), false);
  assert.match(fs.readFileSync(path.join(complete.worktrees.frontend!.path, "packages/shared/cursor.ts"), "utf8"), /v1/);
});

test("direct verification runs real Node tests in a read-only worktree when bubblewrap is available", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-intervention-verification-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "tree");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, "fixture.test.cjs"), `
    const test = require("node:test");
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    test("filesystem scope", () => {
      assert.throws(() => fs.writeFileSync("./workspace-write", "blocked"), { code: "EROFS" });
      let content;
      try {
        content = fs.readFileSync("./restricted.txt", "utf8");
      } catch (error) {
        if (error?.code !== "EACCES") throw error;
        return;
      }
      assert.equal(content, "");
    });
  `);
  const restricted = path.join(cwd, "restricted.txt");
  fs.writeFileSync(restricted, "synthetic fixture");
  const testsPassed = await runInterventionTests({
    cwd, testFiles: ["fixture.test.cjs"], controlDirectory: path.join(root, "control"),
    isDeniedPath: (file) => file === restricted,
  });
  assert.equal(testsPassed, 1);
  assert.equal(fs.readFileSync(restricted, "utf8"), "synthetic fixture");
});

test("repair fuse stops automatic repair and audits two invalid Bot choices across restart", async (t) => {
  let reviews = 0;
  const { runner, start, deps, notices } = await fixture(t, async ({ stage }) =>
    stage === "review" ? review([issue("backend", `backend/distinct-${++reviews}.ts:1`)]) : done);
  const { runId } = await start({ skipFrontend: true, maxTotalRepairRounds: 1 });
  const waiting = (await runner.waitForSettled(runId, 8000))!;
  const gate = waiting.activeGate!;
  assert.equal(waiting.currentRound, 1);
  assert.equal(reviews, 2);
  assert.equal(gate.humanOnly, false);
  assert.equal(gate.authority?.convergenceFuseReason, "max_total_repair_rounds");
  assert.deepEqual(gate.authority?.allowedBotChoices, ["summarize", "stop", "escalate"]);
  const input = { runId, gateId: gate.gateId, choice: "fix-all" as const, decidedBy: "project-bot" as const };
  const first = await runner.answerGate(input);
  assert.equal(first.statusCode, 409);
  assert.equal(first.run?.activeGate?.gateId, gate.gateId);
  assert.equal(first.run?.activeGate?.authority?.fuseSoftRetries, 1);
  const restarted = new WorkflowRunner(deps);
  t.after(() => restarted.dispose());
  const second = await restarted.answerGate(input);
  assert.equal(second.statusCode, 200);
  assert.equal(second.run?.status, "stopped");
  assert.equal(second.run?.gateDecisions.at(-1)?.rejectedBotAnswers?.length, 2);
  assert.match(second.run?.pauseReason ?? "", /防烧光保险丝兜底止损/);
  assert.equal(notices.length, 0);
  assert.match(second.run?.rootCauseReport ?? "", /多轮返修演化监测/);
});

test("Bot signoff requires twenty characters and unchanged reviewed worktrees", async (t) => {
  const { runner, start, deps, mother } = await fixture(t, async ({ stage }) => stage === "review" ? review([]) : done);
  const { runId } = await start();
  const waiting = (await runner.waitForSettled(runId, 8000))!;
  const input = { runId, gateId: waiting.activeGate!.gateId, choice: "summarize" as const,
    decidedBy: "project-bot" as const, reason: "审".repeat(20) };
  assert.equal((await runner.answerGate({ ...input, reason: "审".repeat(19) })).statusCode, 400);
  const added = path.join(waiting.worktrees.frontend!.path, "new-file.ts");
  fs.writeFileSync(added, "export {};\n");
  const changed = await runner.answerGate(input);
  assert.equal(changed.statusCode, 409);
  assert.match(changed.message, /re-review/);
  assert.equal(runner.getRun(runId)?.finalReview.botSignoff, undefined);
  const rereview = await runner.answerGate({ ...input, choice: "re-review" });
  assert.equal(rereview.statusCode, 200, rereview.message);
  const reviewed = (await runner.waitForSettled(runId, 8000))!;
  const approved = { ...input, gateId: reviewed.activeGate!.gateId };
  const replies = await Promise.all([runner.answerGate(approved), runner.answerGate(approved)]);
  assert.deepEqual(replies.map((reply) => reply.statusCode).sort(), [200, 409]);
  const final = (await runner.waitForSettled(runId, 8000))!;
  assert.equal(final.status, "awaiting_final_review");
  assert.equal(final.finalReview.finalizedBy, null);
  assert.equal(final.finalReview.botSignoff?.summary, input.reason);
  assert.equal((await executeWorkflowTool(deps.kernel, mother.id,
    { action: "finalize", runId }, runner.createToolHost())).ok, false);
  assert.equal(runner.getRun(runId)?.status, "awaiting_final_review");
  const restarted = new WorkflowRunner(deps);
  t.after(() => restarted.dispose());
  assert.deepEqual(restarted.getRun(runId)?.finalReview.botSignoff, final.finalReview.botSignoff);
  const more = await restarted.finalizeRun({ runId, action: "request_changes", instruction: "Recheck edge cases." });
  assert.equal(more.statusCode, 200);
  assert.equal(more.run?.finalReview.botSignoff, undefined);
  assert.equal(more.run?.gateDecisions.at(-1)?.reason, input.reason);
  await restarted.waitForSettled(runId, 8000);
});

for (const kind of ["review", "host_verification", "bot_intervention", "fused review"] as const) {
  for (const edit of ["unchanged", "before gate", "after gate"] as const) {
    test(`${kind} signs off only if both worktrees still match the independent review (${edit})`, async (t) => {
      const gateRound = kind === "bot_intervention" || kind === "fused review" ? 1 : 0;
      let round = -1;
      const { runner, start, deps } = await fixture(t, async ({ stage }) => {
        if (stage !== "review") return done;
        round++;
        if (kind === "host_verification" && round === 0) {
          return review([{ ...issue("backend"), category: "environment_blocker" }]);
        }
        return review(gateRound === 1 && round <= gateRound
          ? [issue("backend", kind === "fused review" ? `backend/round-${round}.ts:1` : undefined)] : []);
      });
      const changeFrontend = (state: WorkflowRunState) =>
        fs.appendFileSync(path.join(state.worktrees.frontend!.path, "index.ts"), "// changed after independent review\n");
      const unsubscribe = runner.subscribe(({ event }) => {
        if (edit === "before gate" && event.type === "workflow_review_recorded" && event.review.round === gateRound) {
          changeFrontend(runner.getRun(event.runId)!);
        }
      });
      t.after(unsubscribe);
      const { runId } = await start({
        botInterventionAfterRound: kind === "bot_intervention" ? 1 : 3,
        ...(kind === "host_verification" ? { maxBotAutoHostReReviews: 0 } : {}),
        maxTotalRepairRounds: kind === "fused review" ? 1 : 15,
      });
      const state = (await runner.waitForSettled(runId, 8000))!;
      const gate = state.activeGate!;
      assert.equal(gate.gateKind, kind === "fused review" ? "review" : kind);
      assert.equal(gate.round, gateRound);
      assert.equal(gate.authority?.convergenceFuseTriggered ?? false, kind === "fused review");
      assert.ok(state.reviews.at(-1)?.workspaceFingerprint);
      assert.ok(gate.openedWorkspaceFingerprint);
      assert.equal(gate.openedWorkspaceFingerprint === state.reviews.at(-1)?.workspaceFingerprint, edit !== "before gate");
      if (edit === "after gate") changeFrontend(state);
      const input = { runId, gateId: gate.gateId, choice: "summarize" as const, decidedBy: "project-bot" as const,
        reason: "The independent review and validation evidence support proceeding to final review." };
      const summary = await runner.answerGate(input);
      assert.equal(summary.statusCode, edit === "unchanged" ? 200 : 409, summary.message);
      if (edit === "unchanged") {
        const settled = (await runner.waitForSettled(runId, 8000))!;
        assert.equal(settled.status, "awaiting_final_review");
        assert.equal(settled.finalReview.botSignoff?.summary, input.reason);
      } else if (kind === "fused review") {
        assert.equal(runner.getRun(runId)?.finalReview.botSignoff, undefined);
        assert.deepEqual(summary.run?.activeGate?.authority?.allowedBotChoices, ["stop", "escalate"]);
        const restarted = new WorkflowRunner(deps);
        t.after(() => restarted.dispose());
        assert.deepEqual(restarted.getRun(runId)?.activeGate?.authority?.allowedBotChoices, ["stop", "escalate"]);
        const stopped = await restarted.answerGate({ ...input, choice: "stop" });
        assert.equal(stopped.run?.status, "stopped");
      } else {
        assert.equal(runner.getRun(runId)?.finalReview.botSignoff, undefined);
        assert.match(summary.message, /re-review/);
        const answer = await runner.answerGate({ ...input, choice: "re-review" });
        assert.equal(answer.statusCode, 200, answer.message);
        const checked = (await runner.waitForSettled(runId, 8000))!;
        assert.equal(checked.reviews.at(-1)?.round, gateRound + 1);
        const fingerprint = checked.reviews.at(-1)?.workspaceFingerprint;
        assert.ok(fingerprint);
        assert.equal(fingerprint === gate.openedWorkspaceFingerprint, edit === "before gate");
      }
    });
  }
}

test("silent delivery corrects the same fuse gate once using the server's allowed choices", async () => {
  const allowed = ["summarize", "stop", "escalate"];
  let active = true;
  const submissions: Array<string | undefined> = [];
  await deliverGateDecision(async (correction) => {
    submissions.push(correction);
    if (!correction) return { ok: false, statusCode: 409, message: "防烧光保险丝已触发。" };
    active = false;
    return { ok: true, statusCode: 200, message: "已停止" };
  }, () => active ? allowed : undefined, async () => assert.fail("Successful correction must not stop twice"));
  assert.equal(submissions.length, 2);
  assert.match(submissions[1]!, /summarize、stop、escalate/);
});

test("stagnation resets on progress and manual escalation remains human-only after the fuse", async (t) => {
  const counts = [3, 3, 2, 2, 2];
  const findings = ["backend/a.ts:1", "backend/b.ts:1", "backend/c.ts:1"].map((location) => issue("backend", location));
  const { runner, start } = await fixture(t, async ({ stage }) =>
    stage === "review" ? review(findings.slice(0, counts.shift())) : done);
  const { runId } = await start({ skipFrontend: true, maxRounds: 0, maxBotInterventions: 0,
    maxBotAutoGateRounds: 0, maxConsecutiveStagnantBotInterventions: 2 });
  for (const expected of [0, 1, 0, 1]) {
    const state = (await runner.waitForSettled(runId, 8000))!;
    assert.equal(state.operationalCounters?.consecutiveStagnantBotInterventions, expected);
    assert.equal(state.activeGate?.authority?.mustEscalateToHuman, false);
    const next = await runner.answerGate({ runId, gateId: state.activeGate!.gateId,
      choice: "instruct-backend", decidedBy: "project-bot", reason: "Narrow the repair to the failing request path." });
    assert.equal(next.statusCode, 200, next.message);
  }
  const fused = (await runner.waitForSettled(runId, 8000))!;
  assert.equal(fused.operationalCounters?.consecutiveStagnantBotInterventions, 2);
  assert.equal(fused.activeGate?.authority?.convergenceFuseReason, "max_consecutive_stagnant_bot_interventions");
  const handoff = await runner.answerGate({ runId, gateId: fused.activeGate!.gateId,
    choice: "escalate", decidedBy: "project-bot", reason: "The project owner must decide the acceptance criteria." });
  assert.equal(handoff.statusCode, 200);
  assert.equal(handoff.run?.activeGate?.humanOnly, true);
  assert.equal((await runner.answerGate({ runId, gateId: handoff.run!.activeGate!.gateId,
    choice: "stop", decidedBy: "project-bot" })).statusCode, 403);
});

test("start thresholds reject explicit invalid values and expose defaults", async (t) => {
  const { runner, start } = await fixture(t, async ({ stage }) => stage === "review" ? review([]) : done);
  for (const [key, max] of [["maxTotalRepairRounds", 50], ["maxConsecutiveStagnantBotInterventions", 20]] as const) {
    for (const invalid of ["2", null, 1.5, -1, 0, max + 1]) {
      await assert.rejects(start({ [key]: invalid }), new RegExp(key));
    }
  }
  const state = await start();
  assert.equal(state.options.maxTotalRepairRounds, 15);
  assert.equal(state.options.maxConsecutiveStagnantBotInterventions, 5);
  assert.equal(state.options.maxBotAutoHostReReviews, 5);
  assert.equal(state.options.maxBotAutoHandoffRetries, 5);
  assert.equal(state.options.maxBotAutoLongTaskContinues, 5);
  await runner.waitForSettled(state.runId, 8000);
});

for (const action of ["retry", "switch-model"] as const) {
  for (const remaining of [2, 1, 0]) {
    test(`review after ${action} settles Bot stagnation with ${remaining} blockers`, async (t) => {
      let completedReviews = 0;
      let exhaustReview = false;
      const findings = [issue("backend", "backend/a.ts:1"), issue("backend", "backend/b.ts:1")];
      const { runner, start } = await fixture(t, async ({ stage }) => {
        if (stage !== "review") return done;
        if (exhaustReview) return { ok: true, text: "You've hit your weekly limit" };
        completedReviews += 1;
        if (completedReviews === 1 && action === "switch-model") {
          return review([issue("backend", "backend/c.ts:1"), issue("backend", "backend/d.ts:1")]);
        }
        return review(findings.slice(0, completedReviews < 3 ? 2 : remaining));
      });
      const { runId } = await start({ skipFrontend: true, maxRounds: 0, maxConsecutiveStagnantBotInterventions: 2 });
      for (const expected of [0, 1]) {
        const state = (await runner.waitForSettled(runId, 8000))!;
        assert.equal(state.operationalCounters?.consecutiveStagnantBotInterventions, expected);
        exhaustReview = expected === 1;
        const answer = await runner.answerGate({ runId, gateId: state.activeGate!.gateId,
          choice: action === "switch-model" ? "re-review" : "instruct-backend", decidedBy: "project-bot",
          reason: "Check the still failing backend paths and collect evidence." });
        assert.equal(answer.statusCode, 200, answer.message);
      }
      const exhausted = (await runner.waitForSettled(runId, 8000))!;
      assert.equal(exhausted.activeGate?.gateKind, "switch");
      assert.equal(exhausted.activeGate.humanOnly, true);
      assert.equal(exhausted.currentRound, 2);
      exhaustReview = false;
      const resumed = await runner.answerGate({ runId, gateId: exhausted.activeGate.gateId,
        choice: action, decidedBy: "human", switchModel: { mode: "openai-compatible", model: "replacement" } });
      assert.equal(resumed.statusCode, 200, resumed.message);
      const settled = (await runner.waitForSettled(runId, 8000))!;
      assert.equal(settled.gateDecisions.at(-1)?.choice, action);
      assert.equal(settled.reviews.at(-1)?.round, 2);
      assert.equal(settled.reviews.at(-1)?.blockingCount, remaining);
      assert.equal(settled.operationalCounters?.consecutiveStagnantBotInterventions, remaining === 2 ? 2 : 0);
      assert.equal(settled.activeGate?.authority?.convergenceFuseReason,
        remaining === 2 ? "max_consecutive_stagnant_bot_interventions" : undefined);
      if (remaining === 2) assert.deepEqual(settled.activeGate?.authority?.allowedBotChoices, ["summarize", "stop", "escalate"]);
    });
  }
}

test("a legacy intervention with escalate activates the default fuse on restart", async (t) => {
  const { runner, start, deps } = await fixture(t, async ({ stage }) =>
    stage === "review" ? review([issue("backend")]) : done);
  const { runId } = await start({ skipFrontend: true, botInterventionAfterRound: 1 });
  const state = (await runner.waitForSettled(runId, 8000))!;
  const gate = state.activeGate!;
  assert.equal(gate.gateKind, "bot_intervention");
  state.currentRound = gate.round = 15;
  delete state.options.maxTotalRepairRounds;
  delete state.options.maxConsecutiveStagnantBotInterventions;
  delete state.operationalCounters?.consecutiveStagnantBotInterventions;
  delete gate.openedWorkspaceFingerprint;
  const legacyChoices = ["instruct-backend", "instruct-contract", "fix-all", "re-review", "escalate", "stop"] as const;
  gate.allowedChoices = [...legacyChoices];
  gate.authority!.allowedBotChoices = [...legacyChoices];
  gate.recommendedChoice = "fix-all";
  new WorkflowRunStore(deps.dataDir).saveRun(state);
  const restarted = new WorkflowRunner(deps);
  t.after(() => restarted.dispose());
  const fix = { runId, gateId: gate.gateId, choice: "fix-all" as const, decidedBy: "project-bot" as const,
    reason: "Attempt one more repair on the remaining blocker." };
  const first = await restarted.answerGate(fix);
  assert.equal(first.statusCode, 409);
  assert.equal(first.run?.currentRound, 15);
  assert.equal(first.run?.activeGate?.gateId, gate.gateId);
  assert.equal(first.run?.activeGate?.openedWorkspaceFingerprint, undefined);
  assert.equal(first.run?.activeGate?.authority?.fuseSoftRetries, 1);
  assert.equal(first.run?.activeGate?.authority?.convergenceFuseReason, "max_total_repair_rounds");
  const reloaded = new WorkflowRunner(deps);
  t.after(() => reloaded.dispose());
  const second = await reloaded.answerGate(fix);
  assert.equal(second.statusCode, 200);
  assert.equal(second.run?.status, "stopped");
  assert.equal(second.run?.currentRound, 15);
  assert.equal(second.run?.gateDecisions.at(-1)?.rejectedBotAnswers?.length, 2);
});

test("old quota-only gates recover to Bot authority without fabricating a fingerprint", async (t) => {
  const { runner, start, deps } = await fixture(t, async ({ stage }) => stage === "review" ? review([]) : done);
  const { runId } = await start({ skipFrontend: true });
  const state = (await runner.waitForSettled(runId, 8000))!;
  const oldGate = state.activeGate!;
  delete state.options.maxTotalRepairRounds;
  delete state.options.maxConsecutiveStagnantBotInterventions;
  delete state.operationalCounters?.consecutiveStagnantBotInterventions;
  delete oldGate.openedWorkspaceFingerprint;
  oldGate.humanOnly = true;
  Object.assign(oldGate.authority!, { authority: "human", mustEscalateToHuman: true,
    escalationReasons: ["bot_auto_limit_exhausted"], allowedBotChoices: [] });
  const store = new WorkflowRunStore(deps.dataDir);
  store.saveRun(state);
  const restarted = new WorkflowRunner(deps);
  t.after(() => restarted.dispose());
  const reopened = restarted.getRun(runId)!.activeGate!;
  assert.equal(reopened.humanOnly, false);
  assert.equal(reopened.openedWorkspaceFingerprint, undefined);
  assert.equal((await restarted.answerGate({ runId, gateId: reopened.gateId, choice: "summarize",
    decidedBy: "project-bot", reason: "Independent review and completed checks support final review." })).statusCode, 409);
});

for (const mode of ["quota-only", "cleanup failure", "failed cleanup with running writer",
  "recorded running writer", "uncertain systemd dispatch"] as const) {
  test(`legacy intervention restores Bot authority only for a confirmed quota-only lock (${mode})`, async (t) => {
    const { runner, start, deps, wakes } = await fixture(t, async ({ stage }) =>
      stage === "review" ? review([issue("backend")]) : done);
    const { runId } = await start({ skipFrontend: true, botInterventionAfterRound: 1 });
    const state = (await runner.waitForSettled(runId, 8000))!;
    const gate = state.activeGate!;
    assert.equal(gate.gateKind, "bot_intervention");
    const quota = "项目 Bot 干预额度已用尽，仍有核心阻断。";
    const unsafe = "仍有受管任务未安全退出，需主人处理后再继续。";
    gate.humanOnly = true;
    gate.reason = mode === "cleanup failure" || mode === "failed cleanup with running writer" ? unsafe : quota;
    gate.allowedChoices = ["instruct-backend", "instruct-contract", "fix-all", "re-review", "stop"];
    delete gate.openedWorkspaceFingerprint;
    delete state.reviews.at(-1)!.workspaceFingerprint;
    Object.assign(gate.authority!, { authority: "human", mustEscalateToHuman: true,
      escalationReasons: ["quota_exhausted"], allowedBotChoices: [], recommendedReason: gate.reason });
    if (mode !== "quota-only" && mode !== "cleanup failure") {
      const cwd = state.worktrees.backend!.path;
      state.longTasks = [{
        taskId: "legacy-writer", runId, stage: "backend", command: "node writer.js", cwd,
        launchMode: "systemd-user", logPath: path.join(cwd, "writer.log"), metaPath: path.join(cwd, "writer.json"),
        status: mode === "uncertain systemd dispatch" ? "failed" : "running", ownedByRun: true, startedAt: gate.openedAt,
        ...(mode === "uncertain systemd dispatch" ? { pendingUnitDescription: "unverified writer" } : {}),
      }];
    }
    new WorkflowRunStore(deps.dataDir).saveRun(state);
    wakes.length = 0;
    const restarted = new WorkflowRunner(deps);
    t.after(() => restarted.dispose());
    restarted.recoverGateWakes();
    await setImmediate();
    const recovered = restarted.getRun(runId)!.activeGate!;
    assert.equal(recovered.humanOnly, mode !== "quota-only");
    assert.equal(wakes.length, mode === "quota-only" ? 1 : 0);
    const answer = await restarted.answerGate({ runId, gateId: gate.gateId, choice: "stop", decidedBy: "project-bot" });
    assert.equal(answer.statusCode, mode === "quota-only" ? 200 : 403);
    assert.equal(restarted.getRun(runId)?.status, mode === "quota-only" ? "stopped" : "waiting_gate");
  });
}

test("operational budgets retain Bot decisions while conflicts, switch, and business input stay human-only", async (t) => {
  const { runner, start } = await fixture(t, async ({ stage }) => stage === "review" ? review([]) : done);
  const { runId } = await start({ maxBotAutoHandoffRetries: 0, maxBotAutoLongTaskContinues: 0 });
  await runner.waitForSettled(runId, 8000);
  const open = (options: Omit<Parameters<WorkflowRunner["openOperationalGate"]>[0], "runId" | "reason" | "summary">) =>
    runner.openOperationalGate({ runId, reason: "Operational handoff", summary: "Operational evidence", ...options }).gate!;
  const handoff = open({ gateId: "handoff", gateKind: "handoff" });
  assert.equal(handoff.humanOnly, false);
  assert.deepEqual(handoff.authority?.allowedBotChoices, ["stop", "escalate"]);
  const longtask = open({ gateId: "task", gateKind: "longtask-limit", healthy: true });
  assert.equal(longtask.humanOnly, false);
  assert.deepEqual(longtask.authority?.allowedBotChoices, ["continue", "stop", "escalate"]);
  const humanGates: Array<Parameters<typeof open>[0]> = [
    { gateId: "conflict", gateKind: "handoff", workspaceConflicts: ["backend"] },
    { gateId: "switch", gateKind: "switch" },
    { gateId: "input", gateKind: "longtask-input" },
  ];
  for (const gate of humanGates) {
    const hard = open(gate);
    assert.equal(hard.humanOnly, true);
    assert.equal((await runner.answerGate({ runId, gateId: hard.gateId,
      choice: "stop", decidedBy: "project-bot" })).statusCode, 403);
  }
});

test("an unchanged intervention can summarize with unresolved findings recorded for final review", async (t) => {
  const { runner, start } = await fixture(t, async ({ stage }) =>
    stage === "review" ? review([issue("backend")]) : done);
  const { runId } = await start({ skipFrontend: true, maxRounds: 3, botInterventionAfterRound: 1 });
  const state = (await runner.waitForSettled(runId, 8000))!;
  assert.equal(state.activeGate?.gateKind, "bot_intervention");
  const reason = "The independent review recorded the remaining finding and its impact for the owner to assess.";
  const result = await runner.answerGate({ runId, gateId: state.activeGate!.gateId, choice: "summarize",
    decidedBy: "project-bot", reason });
  assert.equal(result.statusCode, 200, result.message);
  const final = (await runner.waitForSettled(runId, 8000))!;
  assert.equal(final.status, "awaiting_final_review");
  assert.equal(final.finalReview.botSignoff?.summary, reason);
  assert.equal(final.finalReview.finalizedBy, null);
});
