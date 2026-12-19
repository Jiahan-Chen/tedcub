import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  SopKernel, workflowDeliveryStatus,
  type WorkflowRunState, type WorkflowStageRuntimeState,
} from "@chat-sop/sop-kernel";
import { callTedcubTool, executeWorkflowTool, listTedcubToolSurface } from "@chat-sop/harness-pi";
import { Hono } from "hono";
import { mountWorkflowFinalizeRoute } from "./workflow-http.js";
import { ActiveTurnHub } from "./active-turns.js";
import { WorkflowDeliveryWakeQueue } from "./workflow-delivery-wake.js";
import { WorkflowRunner, type WorkflowDeliveryWake } from "./workflow-runner.js";
import { WorkflowRunStore } from "./workflow-store.js";

const execFileAsync = promisify(execFile);

async function fixture(t: TestContext, status: WorkflowRunState["status"] = "awaiting_final_review", both = false) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-delivery-"));
  const projectRoot = path.join(dataDir, "project");
  const worktree = path.join(dataDir, "tree");
  fs.mkdirSync(projectRoot);
  const git = async (args: string[], cwd = projectRoot) => (await execFileAsync("git", args, {
    cwd, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" },
  })).stdout.trim();
  await git(["init", "-q", "-b", "main"]);
  const emptyTree = await git(["write-tree"]);
  const baseCommit = await git(["commit-tree", emptyTree, "-m", "baseline"]);
  await git(["update-ref", "refs/heads/main", baseCommit]);
  await git(["worktree", "add", "-q", "-b", "tedcub/fixture", worktree, baseCommit]);
  fs.writeFileSync(path.join(worktree, "shared.ts"), "reviewed work\n");
  const frontend = path.join(dataDir, "frontend");
  if (both) {
    await git(["worktree", "add", "-q", "-b", "tedcub/frontend", frontend, baseCommit]);
    fs.writeFileSync(path.join(frontend, "frontend.ts"), "reviewed frontend\n");
  }
  const kernel = new SopKernel({ dataDir, rolloverSoftTokenLimit: 200_000, rolloverWindowTurns: 8 });
  const parent = kernel.createRoom({ name: "Project", kind: "direct" });
  const other = kernel.createRoom({ name: "Other project", kind: "direct" });
  const runId = "wf_delivery_test";
  const child = kernel.createWorkflowStageSubRoom({
    projectRoomId: parent.id, runId, stage: "backend", attempt: 1, title: "Backend",
    role: "Backend", systemPrompt: "Fixture",
    authState: { preset: "workspace", allowedDirectories: [dataDir], updatedAt: "2026-12-19T04:00:00Z" },
  });
  const stage: WorkflowStageRuntimeState = {
    status: "done", activeSubRoomId: null, supersededSubRoomIds: [], attempts: [], latestOutputExcerpt: null,
  };
  const run: WorkflowRunState = {
    schemaVersion: 1, runId, revision: 1, projectSlug: "project", projectRoomId: parent.id, projectRoot,
    task: "Delivery fixture", profileName: "default", status, currentStage: null, currentRound: 1,
    autoRoundsUsed: 0, createdAt: "2026-12-19T04:00:00Z", updatedAt: "2026-12-19T04:00:00Z",
    options: { useWorktree: true, baseRef: "HEAD", maxRounds: 5, gateMode: "human", skipBackend: false, skipFrontend: !both },
    stages: { research: stage, backend: { ...stage, activeSubRoomId: child.id }, frontend: stage, review: stage, summary: stage },
    worktrees: { backend: { path: worktree, branch: "tedcub/fixture", status: "active", baseCommit },
      frontend: both ? { path: frontend, branch: "tedcub/frontend", status: "active", baseCommit } : null },
    reviews: [], activeGate: null, gateDecisions: [],
    finalReview: {
      summarySubRoomId: null, summaryExcerpt: "Review summary", overlappingFiles: ["shared.ts"],
      finalizedAt: null, finalizedBy: null,
    },
  };
  const store = new WorkflowRunStore(dataDir);
  const runFile = store.saveRun(run);
  const open = (activeTurnHub?: ActiveTurnHub) => {
    const runner = new WorkflowRunner({ kernel, dataDir, hubLessonsDir: null, activeTurnHub });
    t.after(() => runner.dispose());
    return runner;
  };
  const runner = open();
  const wakes: WorkflowDeliveryWake[] = [];
  runner.deliveryWake = { enqueue: (item) => { wakes.push(item); }, isPending: () => false };
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { run, runId, runFile, store, open, runner, wakes, projectRoot, worktree, frontend, baseCommit, git, parent, other, child, kernel };
}

test("historical done delivery is derived without changing run.yaml; manual disposition is persisted", async (t) => {
  const { runner, runId, runFile, store, wakes } = await fixture(t, "done");
  const original = fs.readFileSync(runFile, "utf8");
  const run = runner.getRun(runId)!;
  assert.equal(workflowDeliveryStatus(run), "unmerged");
  assert.equal(run.finalReview.delivery, undefined);
  assert.equal(fs.readFileSync(runFile, "utf8"), original);
  const manual = await runner.finalizeRun({ runId, action: "mark_merged", summary: "   manually checked   " });
  assert.equal(manual.ok, true);
  const delivery = store.loadRun("project", runId)?.finalReview.delivery;
  assert.equal(delivery?.status, "merged");
  assert.equal(delivery?.summary, "manually checked");
  assert.equal(delivery?.updatedBy, "human");
  assert.deepEqual(delivery?.mergedCommits, []);
  assert.equal(wakes.length, 0);
});

test("approval persists before waking once; stage rooms and other projects cannot report", async (t) => {
  const { runner, runId, kernel, parent, other, child, store, wakes } = await fixture(t);
  const report = runner.createToolHost().reportDelivery;
  const persisted: Array<string | undefined> = [];
  runner.deliveryWake!.enqueue = (item) => {
    wakes.push(item);
    persisted.push(store.loadRun("project", runId)?.finalReview.delivery?.status);
  };
  const unapproved = await report({ runId, callerRoomId: parent.id, deliveryStatus: "merge_blocked", attemptId: "none" });
  assert.equal(unapproved.code, "DELIVERY_NOT_APPROVED");
  const input = { runId, action: "approve_and_merge", mergeInstruction: "  leave P2  ", policy: "merge_only" } as const;
  const notices: string[] = [];
  runner.subscribe(({ event }) => {
    if (event.type === "workflow_run_updated" && event.run.finalReview.delivery) notices.push(event.run.finalReview.delivery.status);
  });
  const [first, duplicate] = await Promise.all([runner.finalizeRun(input), runner.finalizeRun(input)]);
  assert.equal(first.run?.status, "done");
  assert.equal(duplicate.code, "MERGE_IN_PROGRESS");
  assert.deepEqual(persisted, ["merging"]);
  assert.deepEqual(notices, ["merging"]);
  assert.equal(kernel.getRoom(child.id)?.archived, true);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].prompt, /shared\.ts/);
  assert.match(wakes[0].prompt, /git push/);
  assert.equal(first.run?.finalReview.delivery?.mergeInstruction, "leave P2");
  assert.equal(first.run?.finalReview.delivery?.targetBranch, "main");
  assert.equal((await runner.finalizeRun({ runId, action: "cleanup_worktrees" })).code, "WORKTREE_BUSY");
  for (const callerRoomId of [child.id, other.id, "missing-room"]) {
    assert.equal((await report({ runId, callerRoomId, attemptId: wakes[0].attemptId,
      deliveryStatus: "merge_blocked", blockedReason: "conflict" })).statusCode, 403);
  }
});

test("reports require Git proof on the authorized target, and retries and restart keep that proof", async (t) => {
  const { runner, runId, parent, open, wakes, worktree, git, baseCommit, kernel, store } = await fixture(t);
  const approved = await runner.finalizeRun({ runId, action: "approve_and_merge" });
  assert.equal(approved.ok, true);
  await git(["add", "shared.ts"], worktree);
  const tree = await git(["write-tree"], worktree);
  const offBranch = await git(["commit-tree", tree, "-p", baseCommit, "-m", "source branch"]);
  await git(["update-ref", "refs/heads/tedcub/fixture", offBranch]);
  fs.writeFileSync(path.join(worktree, "shared.ts"), "unrelated edit to the same file\n");
  await git(["add", "shared.ts"], worktree);
  const unrelatedTree = await git(["write-tree"], worktree);
  const unrelated = await git(["commit-tree", unrelatedTree, "-p", baseCommit, "-m", "unrelated"]);
  const head = await git(["commit-tree", tree, "-p", unrelated, "-m", "merged"]);
  await git(["update-ref", "refs/heads/main", head]);
  const report = runner.createToolHost().reportDelivery;
  const first = { runId, callerRoomId: parent.id, attemptId: wakes[0].attemptId };
  assert.equal((await report({ ...first, deliveryStatus: "merge_blocked" })).code, "BLOCK_REASON_REQUIRED");
  assert.equal((await report({ ...first, deliveryStatus: "merged", mergedCommits: [head] })).code, "INVALID_ARGUMENT");
  const merged = { deliveryStatus: "merged", verificationSummary: "tests passed", targetBranch: "main" } as const;
  assert.equal((await report({ ...first, ...merged, targetBranch: "tedcub/fixture", mergedCommits: [offBranch] })).code, "INVALID_COMMIT");
  for (const hash of ["--help", "0123456789012345678901234567890123456789", offBranch, baseCommit, unrelated]) {
    assert.equal((await report({ ...first, ...merged, mergedCommits: [hash] })).code, "INVALID_COMMIT");
  }
  const inFlight = report({ ...first, ...merged, mergedCommits: [head] });
  assert.equal((await report({ ...first, deliveryStatus: "merge_blocked", blockedReason: "conflict" })).ok, true);
  assert.equal(store.loadRun("project", runId)?.finalReview.delivery?.targetBranch, "main");
  assert.equal((await runner.finalizeRun({ runId, action: "retry_merge" })).ok, true);
  assert.equal(wakes.length, 2);
  assert.equal((await inFlight).code, "STALE_DELIVERY_REPORT");
  assert.equal((await report({ ...first, ...merged, mergedCommits: [head] })).code, "STALE_DELIVERY_REPORT");
  runner.dispose();
  const restarted = open();
  const restartedWakes: WorkflowDeliveryWake[] = [];
  restarted.deliveryWake = { enqueue: (item) => { restartedWakes.push(item); }, isPending: () => false };
  restarted.notifyInterruptedDeliveries();
  assert.equal(restartedWakes.length, 0);
  assert.equal(restarted.getRun(runId)?.finalReview.delivery?.status, "merging");
  assert.ok(kernel.getRoomMessagesWindow(parent.id).messages.some((msg) =>
    msg.content.includes("合入回执尚未收到")));
  assert.equal((await restarted.finalizeRun({ runId, action: "retry_merge" })).code, "MERGE_RETRY_NOT_READY");
  const result = await restarted.createToolHost().reportDelivery({ ...first, attemptId: wakes[1].attemptId, ...merged,
    mergedCommits: [head.slice(0, 12)], p2Handled: [{ findingSummary: "P2 fixture", action: "deferred" }] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.run?.finalReview.delivery?.mergedCommits, [head]);
  assert.equal(result.run?.finalReview.delivery?.p2Handled[0].action, "deferred");
  assert.equal((await restarted.finalizeRun({ runId, action: "mark_discarded" })).code, "INVALID_DELIVERY_STATE");
});

test("a human can register historical Git results without carrying over failed Bot verification", async (t) => {
  const { runner, runId, parent, baseCommit, store, wakes } = await fixture(t, "done");
  assert.equal((await runner.finalizeRun({ runId, action: "approve_and_merge" })).ok, true);
  const report = runner.createToolHost().reportDelivery;
  assert.equal((await report({
    runId, attemptId: wakes[0].attemptId, callerRoomId: parent.id, deliveryStatus: "merge_blocked",
    blockedReason: "fixture", verificationSummary: "failed validation",
    p2Handled: [{ findingSummary: "P2 fixture", action: "deferred" }],
  })).ok, true);
  assert.equal((await runner.finalizeRun({
    runId, action: "mark_merged", mergedCommits: [baseCommit], targetBranch: "main", summary: "human verified",
  })).ok, true);
  const delivery = store.loadRun("project", runId)?.finalReview.delivery;
  assert.deepEqual(delivery?.mergedCommits, [baseCommit]);
  assert.deepEqual(delivery?.p2Handled, []);
  assert.equal(delivery?.verificationSummary, null);
  assert.equal(delivery?.summary, "human verified");
});

test("production delivery FIFO waits for the room, serializes two runs and never replays failed attempts", async (t) => {
  const { run, runId, runner: initial, parent, open, store } = await fixture(t);
  const secondId = "wf_second_delivery";
  const second = structuredClone(run);
  second.runId = secondId;
  second.stages.backend.activeSubRoomId = null;
  store.saveRun(second);
  initial.dispose();
  const turns = new ActiveTurnHub();
  const runner = open(turns);
  const busy = turns.createRun(parent.id, "existing mother-room turn");
  let notifyFirstStarted!: () => void;
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => { notifyFirstStarted = resolve; });
  const firstMayFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const dispatched: WorkflowDeliveryWake[] = [];
  const queue = new WorkflowDeliveryWakeQueue({
    getSettlement: (roomId) => turns.getUnsettledRoomTurn(roomId),
    isActive: (item) => runner.canDispatchDelivery(item),
    deliver: async (item) => {
      dispatched.push(item);
      if (item.runId === runId) {
        notifyFirstStarted();
        await firstMayFinish;
        throw new Error("turn interrupted");
      }
      await runner.createToolHost().reportDelivery({
        runId: item.runId, attemptId: item.attemptId, callerRoomId: parent.id,
        deliveryStatus: "merge_blocked", blockedReason: "reported by Bot",
      });
      runner.recordDeliveryWakeFailure(item, "late transport error");
    },
    onFailure: (item) => runner.recordDeliveryWakeFailure(item, "turn interrupted"),
  });
  runner.deliveryWake = queue;
  const first = await runner.finalizeRun({ runId, action: "approve_and_merge" });
  assert.equal(first.ok, true);
  const attempt = {
    projectRoomId: parent.id, runId, attemptId: first.run!.finalReview.delivery!.attemptId!, prompt: "duplicate",
  };
  queue.enqueue(attempt);
  queue.enqueue({ ...attempt, attemptId: "stale" });
  assert.equal((await runner.finalizeRun({ runId, action: "approve_and_merge" })).code, "MERGE_IN_PROGRESS");
  assert.equal((await runner.finalizeRun({ runId: secondId, action: "approve_and_merge" })).ok, true);
  assert.equal(dispatched.length, 0);
  turns.markRunSettled(busy);
  await firstStarted;
  assert.equal(queue.isPending(attempt), true);
  assert.deepEqual(dispatched.map((item) => item.runId), [runId]);
  releaseFirst();
  await nextTurn();
  assert.deepEqual(dispatched.map((item) => item.runId), [runId, secondId]);
  assert.equal(queue.isPending(attempt), false);
  assert.equal(store.loadRun("project", runId)?.finalReview.delivery?.blockedReason, "turn interrupted");
  assert.equal(store.loadRun("project", secondId)?.finalReview.delivery?.blockedReason, "reported by Bot");
});

test("an aged attempt can be retried only after its queued wake clears", async (t) => {
  const { runner, runId, store, open, wakes } = await fixture(t);
  assert.equal((await runner.finalizeRun({ runId, action: "approve_and_merge" })).ok, true);
  runner.dispose();
  const stored = store.loadRun("project", runId)!;
  stored.finalReview.delivery!.updatedAt = "2020-01-01T00:00:00Z";
  store.saveRun(stored);
  const restarted = open();
  const enqueue = (item: WorkflowDeliveryWake) => { wakes.push(item); };
  restarted.deliveryWake = { enqueue, isPending: () => true };
  assert.equal((await restarted.finalizeRun({ runId, action: "retry_merge" })).code, "MERGE_RETRY_NOT_READY");
  restarted.deliveryWake = { enqueue, isPending: () => false };
  assert.equal((await restarted.finalizeRun({ runId, action: "retry_merge" })).ok, true);
  assert.equal(wakes.length, 2);
  assert.notEqual(wakes[0].attemptId, wakes[1].attemptId);
});

test("legacy archive remains unmerged until explicitly discarded by the owner", async (t) => {
  const { runner, runId, parent, wakes } = await fixture(t);
  const archived = await runner.finalizeRun({ runId, action: "mark_done" });
  assert.equal(archived.run?.finalReview.delivery?.status, "unmerged");
  const discarded = await runner.finalizeRun({ runId, action: "mark_discarded" });
  assert.equal(discarded.run?.finalReview.delivery?.status, "discarded");
  assert.equal(discarded.run?.worktrees.backend?.status, "active");
  assert.equal((await runner.finalizeRun({ runId, action: "approve_and_merge" })).code, "INVALID_DELIVERY_STATE");
  const report = runner.createToolHost().reportDelivery;
  assert.equal((await report({ runId, callerRoomId: parent.id, deliveryStatus: "discarded" })).ok, true);
  assert.equal(wakes.length, 0);
});

test("absent delivery dispatcher leaves final review untouched and a synchronous wake failure is visible", async (t) => {
  const { runner, runId, store } = await fixture(t);
  runner.deliveryWake = undefined;
  assert.equal((await runner.finalizeRun({ runId, action: "approve_and_merge" })).code, "DELIVERY_WAKE_FAILED");
  assert.equal(store.loadRun("project", runId)?.status, "awaiting_final_review");
  runner.deliveryWake = { enqueue: () => { throw new Error("offline"); }, isPending: () => false };
  assert.equal((await runner.finalizeRun({ runId, action: "approve_and_merge" })).code, "DELIVERY_WAKE_FAILED");
  assert.equal(store.loadRun("project", runId)?.finalReview.delivery?.status, "merge_blocked");
});

const finalizePath = (runId: string) => `/api/workflows/runs/${runId}/finalize`;
const post = (body: unknown) => ({
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

test("the mounted finalize route forwards seven actions and rejects invalid delivery payloads before calling Runner", async () => {
  const calls: Parameters<WorkflowRunner["finalizeRun"]>[0][] = [];
  const app = new Hono();
  mountWorkflowFinalizeRoute(app, {
    async finalizeRun(input) {
      calls.push(JSON.parse(JSON.stringify(input)));
      return { ok: true, statusCode: 200, message: "fixture" };
    },
  }, { listRooms: () => [] });
  const valid = [
    { action: "mark_done" },
    { action: "request_changes", instruction: "review again" },
    { action: "cleanup_worktrees", force: false, confirmationId: "confirm" },
    { action: "approve_and_merge", policy: "merge_only", mergeInstruction: "retain the original scope" },
    { action: "retry_merge", mergeInstruction: "retry" },
    { action: "mark_merged", targetBranch: "main", mergedCommits: ["abcd"], summary: "manual" },
    { action: "mark_discarded" },
  ];
  for (const payload of valid) {
    assert.equal((await app.request(finalizePath("path_run"), post(payload))).status, 200, payload.action);
  }
  assert.deepEqual(calls, valid.map((payload) => ({ runId: "path_run", ...payload })));
  for (const payload of [
    { action: "approve_and_merge", policy: "manual" },
    { action: "approve_and_merge", mergeInstruction: true },
    { action: "approve_and_merge", approvedBy: "human" },
    { action: "retry_merge", policy: "merge_only" },
    { action: "retry_merge", mergeInstruction: "bad\0text" },
    { action: "retry_merge", mergeInstruction: "x".repeat(4001) },
    { action: "mark_merged", targetBranch: ["main"] },
    { action: "mark_merged", targetBranch: "x".repeat(256) },
    { action: "mark_merged", mergedCommits: ["--help"] },
    { action: "mark_merged", mergedCommits: Array(17).fill("abcd") },
    { action: "mark_merged", summary: "x".repeat(4001) },
    { action: "mark_merged", summary: "bad\0text" },
    { action: "mark_discarded", runId: "spoofed" },
    { action: "request_changes" },
    { action: "request_changes", instruction: "" },
    { action: "request_changes", instruction: 42 },
    { action: "request_changes", instruction: "bad\0text" },
    { action: "cleanup_worktrees", confirmationId: "bad\0text" },
    { action: "mark_done", instruction: 42 },
  ]) {
    const response = await app.request(finalizePath("path_run"), post(payload));
    assert.equal(response.status, 400, JSON.stringify(payload).slice(0, 90));
    assert.equal((await response.json()).code, "INVALID_ARGUMENT");
  }
  assert.equal(calls.length, 7);
});

test("the real delivery tool uses the actual caller, preserves attempt errors and persists receipts", async (t) => {
  const { runner, store, kernel, parent, child, other, runId, wakes, git, worktree, baseCommit } = await fixture(t);
  const app = new Hono();
  mountWorkflowFinalizeRoute(app, runner, kernel);
  assert.equal((await app.request(finalizePath(runId), post({ action: "approve_and_merge" }))).status, 200);
  const host = runner.createToolHost();
  const report = t.mock.method(host, "reportDelivery");
  const invoke = (roomId: string, fields: Record<string, unknown>) =>
    executeWorkflowTool(kernel, roomId, { action: "report_delivery", runId, deliveryStatus: "merging", ...fields }, host);
  const attemptId = wakes[0].attemptId;
  const tool = listTedcubToolSurface(kernel, { defaultRoomId: parent.id, workflowHost: host })
    .find(({ name }) => name === "tedcub_workflow");
  assert.ok(tool);
  const schema = tool.inputSchema as { properties: Record<string, { enum?: string[] }>; allOf?: unknown[] };
  assert.ok(schema.properties.action.enum?.includes("report_delivery"));
  assert.ok(schema.properties.attemptId);
  assert.ok(schema.allOf?.length);
  const deniedChild = await invoke(child.id, { callerRoomId: parent.id });
  assert.equal(deniedChild.statusCode, 403);
  assert.match(deniedChild.text, /^403 DELIVERY_FORBIDDEN/);
  assert.equal(report.mock.callCount(), 0);
  const deniedOther = await invoke(other.id, { callerRoomId: parent.id });
  assert.match(deniedOther.text, /^403 DELIVERY_FORBIDDEN/);
  assert.equal(report.mock.callCount(), 1);
  assert.equal(report.mock.calls[0].arguments[0].callerRoomId, other.id);
  for (const options of [{}, { attemptId: "old-attempt" }, { attemptId: {} }]) {
    assert.match((await invoke(parent.id, options)).text, /^409 STALE_DELIVERY_REPORT/);
  }
  assert.equal((await invoke(parent.id, { attemptId, summary: "working" })).ok, true);
  assert.equal(store.loadRun("project", runId)?.finalReview.delivery?.summary, "working");
  assert.equal((await invoke(parent.id, { attemptId, deliveryStatus: "merge_blocked", blockedReason: "busy" })).ok, true);
  assert.equal(store.loadRun("project", runId)?.finalReview.delivery?.blockedReason, "busy");
  assert.equal((await app.request(finalizePath(runId), post({ action: "retry_merge" }))).status, 200);
  assert.match((await invoke(parent.id, { attemptId })).text, /^409 STALE_DELIVERY_REPORT/);
  await git(["add", "shared.ts"], worktree);
  const commit = await git(["commit-tree", await git(["write-tree"], worktree), "-p", baseCommit, "-m", "delivery"]);
  await git(["update-ref", "refs/heads/main", commit]);
  assert.equal((await invoke(parent.id, {
    attemptId: wakes[1].attemptId, deliveryStatus: "merged", mergedCommits: [commit], verificationSummary: "passed",
  })).ok, true);
  assert.deepEqual(store.loadRun("project", runId)?.finalReview.delivery?.mergedCommits, [commit]);
  assert.equal(report.mock.callCount(), 8);
});

test("MCP confirms a human discard without writing a new receipt", async (t) => {
  const { runner, kernel, parent, other, runId, runFile } = await fixture(t);
  assert.equal((await runner.finalizeRun({ runId, action: "mark_discarded" })).ok, true);
  const saved = fs.readFileSync(runFile, "utf8");
  const args = { action: "report_delivery", runId, deliveryStatus: "discarded" };
  const workflowHost = runner.createToolHost();
  const mother = await callTedcubTool(kernel, "tedcub_workflow", args, { defaultRoomId: parent.id, workflowHost });
  assert.equal(mother.ok, true);
  assert.equal(fs.readFileSync(runFile, "utf8"), saved);
  const outsider = await callTedcubTool(kernel, "tedcub_workflow", args, { defaultRoomId: other.id, workflowHost });
  assert.equal(outsider.ok, false);
  assert.match(outsider.text, /^403 DELIVERY_FORBIDDEN/);
});

for (const mode of ["partial", "complete", "reverted", "p2", "overlap", "unreported"] as const) {
  test(`delivery verifies both worktrees and the final target: ${mode}`, async (t) => {
    const { runner, store, runId, parent, wakes, baseCommit, worktree, frontend, git } =
      await fixture(t, "awaiting_final_review", true);
    if (mode === "overlap") fs.writeFileSync(path.join(frontend, "shared.ts"), "conflicting frontend work\n");
    assert.equal((await runner.finalizeRun({ runId, action: "approve_and_merge" })).ok, true);
    await git(["add", "frontend.ts"], frontend);
    const frontendTree = await git(["write-tree"], frontend);
    const frontendCommit = await git(["commit-tree", frontendTree, "-p", baseCommit, "-m", "frontend"]);
    let tip = frontendCommit;
    const hashes = [frontendCommit];
    if (mode !== "partial") {
      if (mode === "p2") fs.appendFileSync(path.join(worktree, "shared.ts"), "authorized P2 followup\n");
      if (mode === "overlap") fs.appendFileSync(path.join(worktree, "shared.ts"), "fused frontend work\n");
      fs.copyFileSync(path.join(frontend, "frontend.ts"), path.join(worktree, "frontend.ts"));
      await git(["add", "frontend.ts", "shared.ts"], worktree);
      tip = await git(["commit-tree", await git(["write-tree"], worktree), "-p", frontendCommit, "-m", "backend"]);
      if (mode !== "unreported") hashes.push(tip);
      if (mode === "reverted") tip = await git(["commit-tree", frontendTree, "-p", tip, "-m", "revert backend"]);
    }
    await git(["update-ref", "refs/heads/main", tip]);
    const result = await runner.createToolHost().reportDelivery({
      runId, callerRoomId: parent.id, attemptId: wakes[0].attemptId,
      deliveryStatus: "merged", mergedCommits: hashes, verificationSummary: "checks passed",
      ...(mode === "p2" ? { p2Handled: [{ findingSummary: "P2", action: "fixed" as const }] } : {}),
    });
    const delivery = store.loadRun("project", runId)?.finalReview.delivery;
    assert.equal(result.ok, mode === "complete");
    assert.equal(delivery?.status, mode === "complete" ? "merged" : "merge_blocked");
    if (mode !== "complete") assert.match(delivery?.blockedReason ?? "", /人工/);
  });
}

for (const limit of ["files", "bytes"] as const) {
  test(`truncated Git evidence blocks approval without dispatch: ${limit}`, async (t) => {
    const { runner, runId, store, wakes, worktree } = await fixture(t);
    if (limit === "files") {
      for (let i = 0; i < 128; i++) fs.writeFileSync(path.join(worktree, `extra-${i}.ts`), "extra\n");
    } else {
      fs.writeFileSync(path.join(worktree, "large.bin"), Buffer.alloc(16 * 1024 * 1024 + 1));
    }
    assert.equal((await runner.finalizeRun({ runId, action: "approve_and_merge" })).code, "GIT_VERIFY_FAILED");
    const delivery = store.loadRun("project", runId)?.finalReview.delivery;
    assert.equal(delivery?.status, "merge_blocked");
    assert.equal(delivery?.gitEvidence?.truncated, true);
    assert.equal(delivery?.gitEvidence?.complete, false);
    assert.equal(wakes.length, 0);
  });
}

test("a detached source worktree leaves incomplete evidence for manual review", async (t) => {
  const { runner, runId, store, wakes, worktree, baseCommit, git } = await fixture(t);
  await git(["update-ref", "--no-deref", "HEAD", baseCommit], worktree);
  const result = await runner.finalizeRun({ runId, action: "approve_and_merge" });
  assert.equal(result.code, "GIT_VERIFY_FAILED");
  const delivery = store.loadRun("project", runId)?.finalReview.delivery;
  assert.equal(delivery?.status, "merge_blocked");
  assert.equal(delivery?.gitEvidence?.complete, false);
  assert.match(delivery?.blockedReason ?? "", /人工/);
  assert.equal(wakes.length, 0);
});
