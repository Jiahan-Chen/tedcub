import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { SopKernel, type WorkflowRunState } from "@chat-sop/sop-kernel";
import { WorkflowRunner, type WorkflowRunnerDeps } from "./workflow-runner.js";
import { WorkflowRunStore } from "./workflow-store.js";
import { WorktreeRequestError } from "./workflow-worktree-git.js";
import { cleanupWorktreesForRun, createStageWorktree, WorktreeCleanupConfirmations } from "./workflow-worktree.js";
import { WorkflowWorktreeHealth } from "./workflow-worktree-health.js";

const exec = promisify(execFile);

async function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-worktree-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, "project");
  const worktreeBaseDir = path.join(root, "managed");
  fs.mkdirSync(projectRoot);
  const git = async (dir: string, ...args: string[]) => (await exec("git", args, { cwd: dir, encoding: "utf8" })).stdout.trim();
  await git(projectRoot, "init", "-b", "main");
  await git(projectRoot, "config", "user.name", "Tedcub test");
  await git(projectRoot, "config", "user.email", "fixture@example.test");
  for (const file of ["中文 空格.txt", "delete.txt", "rename.txt", "normal.txt"]) {
    fs.writeFileSync(path.join(projectRoot, file), "before\n");
  }
  async function record(dir: string, ref: string, subject: string, parent?: string) {
    await git(dir, "add", "-A");
    const commit = await git(dir, "commit-tree", await git(dir, "write-tree"), "-m", subject, ...(parent ? ["-p", parent] : []));
    await git(dir, "update-ref", ref, commit);
    return commit;
  }
  const baseCommit = await record(projectRoot, "refs/heads/main", "初始提交");
  const create = (runId: string, role: "backend" | "frontend") =>
    createStageWorktree({ projectRoot, worktreeBaseDir, baseCommit, projectSlug: "project", runId, role });
  const runs: WorkflowRunState[] = [];
  const health = new WorkflowWorktreeHealth(() => runs, () => [], worktreeBaseDir);
  return { root, projectRoot, worktreeBaseDir, baseCommit, create, runs, health, git, record };
}

async function finalReviewFixture(t: TestContext, tasks: Pick<WorkflowRunnerDeps, "launchLongTask" | "cleanupLongTasks"> = {}) {
  const f = await fixture(t);
  const dataDir = path.join(f.root, "data");
  const kernel = new SopKernel({ dataDir, rolloverSoftTokenLimit: 12_000, rolloverWindowTurns: 6 });
  const room = kernel.createRoom({ name: "Project bot", kind: "direct" });
  const runner = new WorkflowRunner({
    kernel, dataDir, hubLessonsDir: null, worktreeBaseDir: f.worktreeBaseDir,
    executeTurn: async ({ stage }) => ({
      ok: true,
      text: stage === "review" ? ["```json:workflow-review", JSON.stringify({
        verdict: "PASS", summary: "审阅通过", contractCheck: "ok", findings: [], requiredChecks: ["typecheck"],
      }), "```"].join("\n") : `${stage} completed`,
    }),
    ...tasks,
  });
  t.after(() => { runner.dispose(); kernel.dispose(); });
  const { runId } = await runner.startRun({
    projectRoomId: room.id, projectRoot: f.projectRoot, task: "校验工作树清理", useWorktree: true, gateMode: "human",
  });
  const gate = (await runner.waitForSettled(runId, 5000))?.activeGate;
  assert.ok(gate);
  assert.equal((await runner.answerGate({ runId, gateId: gate.gateId, choice: "summarize", decidedBy: "human" })).ok, true);
  const run = await runner.waitForSettled(runId, 5000);
  assert.equal(run?.status, "awaiting_final_review");
  assert.ok(run?.worktrees.backend && run.worktrees.frontend);
  const clean = (force = false, confirmationId?: string) =>
    runner.finalizeRun({ runId, action: "cleanup_worktrees", force, confirmationId });
  const start = () => runner.launchLongTask({ runId, stage: "backend", command: "printf fixture" });
  return { ...f, run, runner, clean, start, dataDir };
}

async function orphanConfirmation(cleaning: Promise<unknown>): Promise<string> {
  let confirmationId = "";
  await assert.rejects(cleaning, (error: unknown) => {
    assert.ok(error instanceof WorktreeRequestError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "CONFIRMATION_REQUIRED");
    assert.ok(error.confirmationId && error.warnings?.length);
    confirmationId = error.confirmationId;
    return true;
  });
  return confirmationId;
}

test("cleanup confirmations are independent, scope-bound, expiring and single-use", (t) => {
  const confirmations = new WorktreeCleanupConfirmations();
  const targetKey = JSON.stringify(["run", "/repo", "wf_A"]);
  const target = { key: targetKey, identity: "directory A", fingerprint: "risk A" };
  const newer = { ...target, fingerprint: "risk B" };
  const windowA = confirmations.authorize(target, false, true);
  const windowB = confirmations.authorize(newer, false, true);
  const sameRisk = confirmations.authorize(newer, false, true);
  assert.ok(!windowA.authorized && !windowB.authorized && !sameRisk.authorized);
  const stale = confirmations.authorize(newer, true, true, windowA.confirmationId);
  assert.ok(!stale.authorized);
  assert.equal(new Set([windowA.confirmationId, windowB.confirmationId, sameRisk.confirmationId, stale.confirmationId]).size, 4);
  assert.equal(confirmations.authorize(newer, true, true, windowB.confirmationId).authorized, true);
  assert.equal(confirmations.authorize(newer, true, false, windowB.confirmationId).authorized, false);
  assert.equal(new WorktreeCleanupConfirmations().authorize(newer, true, true, sameRisk.confirmationId).authorized, false);
  for (const [source, destination] of [
    [["run", "/repo", "wf_A"], ["run", "/repo", "wf_B"]],
    [["run", "/repo", "wf_A"], ["orphan", "/repo", "wf_A"]],
    [["orphan", "/repo", "/target"], ["orphan", "/repo", "/other"]],
    [["orphan", "/repo", "/target"], ["orphan", "/other", "/target"]],
  ]) {
    const issued = confirmations.authorize({ ...target, key: JSON.stringify(source) }, false, true);
    assert.ok(!issued.authorized);
    assert.equal(confirmations.authorize({ ...target, key: JSON.stringify(destination) }, true, true, issued.confirmationId).authorized, false);
  }
  const expiredAt = Date.now() + 5 * 60_000;
  const clock = t.mock.method(Date, "now", () => expiredAt);
  try {
    assert.equal(confirmations.authorize(newer, true, true, sameRisk.confirmationId).authorized, false);
  } finally {
    clock.mock.restore();
  }
});

test("registered cleanup rejects tokenless force and an old window after a second role changes", async (t) => {
  const { run, clean, git, projectRoot } = await finalReviewFixture(t);
  const backend = run.worktrees.backend!.path;
  const frontend = run.worktrees.frontend!.path;
  const backendFile = path.join(backend, "backend-local.txt");
  const frontendFile = path.join(frontend, "frontend-local.txt");
  const tokenless = new Set<string>();
  for (const id of [undefined, "", undefined]) {
    const response = await clean(true, id);
    assert.equal(response.code, "CONFIRMATION_REQUIRED");
    assert.ok(response.confirmationId && response.warnings?.length);
    tokenless.add(response.confirmationId);
  }
  assert.equal(tokenless.size, 3);
  fs.writeFileSync(backendFile, "backend\n");
  const first = await clean();
  assert.equal(first.statusCode, 409);
  assert.equal(first.requiresConfirmation, true);
  assert.ok(first.confirmationId);
  assert.deepEqual(first.warnings?.map((warning) => warning.split(" ")[0]), ["backend"]);

  fs.writeFileSync(frontendFile, "frontend\n");
  const second = await clean();
  assert.ok(second.confirmationId);
  const changed = await clean(true, first.confirmationId);
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.requiresConfirmation, true);
  assert.ok(changed.confirmationId);
  assert.equal(new Set([first.confirmationId, second.confirmationId, changed.confirmationId]).size, 3);
  assert.deepEqual(changed.warnings?.map((warning) => warning.split(" ")[0]), ["backend", "frontend"]);
  assert.equal(fs.readFileSync(backendFile, "utf8"), "backend\n");
  assert.equal(fs.readFileSync(frontendFile, "utf8"), "frontend\n");
  const registrations = await git(projectRoot, "worktree", "list", "--porcelain");
  assert.ok(registrations.includes(backend) && registrations.includes(frontend));

  assert.equal((await clean(true, second.confirmationId)).ok, true);
  assert.ok(!fs.existsSync(backend) && !fs.existsSync(frontend));
});

test("failed removal consumes its ID and partial cleanup confirms only the remaining role", async (t) => {
  const { run, clean, root, dataDir } = await finalReviewFixture(t);
  const backend = run.worktrees.backend!.path;
  const frontend = run.worktrees.frontend!.path;
  fs.writeFileSync(path.join(backend, "first.txt"), "first\n");
  const realGit = (await exec("which", ["git"])).stdout.trim();
  const bin = path.join(root, "bin");
  const shim = path.join(bin, "git");
  fs.mkdirSync(bin);
  const previousPath = process.env.PATH;
  const withRemovalHook = async (hook: string, confirmationId: string) => {
    fs.writeFileSync(shim, `#!${process.execPath}
const args = process.argv.slice(2);
const backendRemoval = args.at(-1) === ${JSON.stringify(backend)} && args.includes("worktree") && args.includes("remove");
if (backendRemoval) {
  ${hook}
}
const result = require("node:child_process").spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
    process.env.PATH = `${bin}:${previousPath}`;
    try {
      return await clean(true, confirmationId);
    } finally {
      process.env.PATH = previousPath;
    }
  };
  const first = await clean();
  assert.ok(first.confirmationId);
  const refused = await withRemovalHook("process.exit(1);", first.confirmationId);
  assert.equal(refused.code, "CLEANUP_FAILED");
  assert.ok(fs.existsSync(backend) && fs.existsSync(frontend));
  const retry = await clean(true, first.confirmationId);
  assert.equal(retry.code, "CONFIRMATION_REQUIRED");
  assert.ok(retry.confirmationId);
  assert.ok(fs.existsSync(backend) && fs.existsSync(frontend));

  const frontendFile = path.join(frontend, "updated.txt");
  const partial = await withRemovalHook(`
    const result = require("node:child_process").spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
    if (result.status === 0) require("node:fs").writeFileSync(${JSON.stringify(frontendFile)}, "updated\\n");
    process.exit(result.status ?? 1);
  `, retry.confirmationId);
  assert.equal(partial.code, "CONFIRMATION_REQUIRED");
  assert.ok(partial.confirmationId && partial.confirmationId !== retry.confirmationId);
  assert.deepEqual(partial.warnings?.map((warning) => warning.split(" ")[0]), ["frontend"]);
  assert.ok(!fs.existsSync(backend));
  assert.equal(fs.readFileSync(frontendFile, "utf8"), "updated\n");
  const store = new WorkflowRunStore(dataDir);
  const persisted = store.loadRun(run.projectSlug, run.runId);
  assert.equal(persisted?.worktrees.backend?.status, "cleaned");
  assert.equal(persisted?.worktrees.frontend?.status, "active");
  assert.ok(!fs.readFileSync(store.getRunFilePath(run.projectSlug, run.runId), "utf8").includes(partial.confirmationId));
  assert.equal((await clean(true, retry.confirmationId)).code, "CONFIRMATION_REQUIRED");
  assert.equal((await clean(true, partial.confirmationId)).ok, true);
  assert.ok(!fs.existsSync(frontend));
});

test("a registered role disappearing invalidates the paired cleanup before removal", async (t) => {
  const { run, clean, root } = await finalReviewFixture(t);
  const backend = run.worktrees.backend!.path;
  const frontend = run.worktrees.frontend!.path;
  fs.writeFileSync(path.join(backend, "first.txt"), "first\n");
  const preflight = await clean();
  assert.ok(preflight.confirmationId);
  fs.renameSync(frontend, path.join(root, "moved-frontend"));
  const changed = await clean(true, preflight.confirmationId);
  assert.equal(changed.code, "TARGET_CHANGED");
  assert.equal(changed.confirmationId, undefined);
  assert.ok(fs.existsSync(backend));
});

test("worktree cleanup excludes pending and running long tasks and blocks a launch while cleaning", async (t) => {
  let releaseLaunch!: () => void;
  const launchBarrier = new Promise<void>((resolve) => { releaseLaunch = resolve; });
  t.after(releaseLaunch);
  let canStop = false;
  const { run, runner, clean, start } = await finalReviewFixture(t, {
    launchLongTask: async (req) => {
      await launchBarrier;
      return {
        taskId: "test-task", runId: req.runId, stage: req.stage, command: req.command, cwd: req.cwd,
        logPath: path.join(req.runDir, "test.log"), metaPath: path.join(req.runDir, "test.json"),
        launchMode: "detached", status: "running", ownedByRun: true, startedAt: new Date().toISOString(),
      };
    },
    cleanupLongTasks: async (tasks) => ({
      tasks: canStop ? tasks.map((task) => ({ ...task, status: "stopped" })) : tasks,
      cleanedTaskIds: canStop ? tasks.map((task) => task.taskId) : [], skippedExternalTaskIds: [], warnings: [],
    }),
  });
  const backend = run.worktrees.backend!.path;
  const frontend = run.worktrees.frontend!.path;
  fs.writeFileSync(path.join(backend, "task-local.txt"), "task\n");
  const before = await clean();
  assert.ok(before.confirmationId);
  const launch = start();
  assert.equal((await clean(true, before.confirmationId)).code, "WORKTREE_BUSY", "launch is still in flight");
  assert.ok(fs.existsSync(backend) && fs.existsSync(frontend));
  releaseLaunch();
  assert.equal((await launch).ok, true);
  assert.equal((await clean(true, before.confirmationId)).code, "WORKTREE_BUSY", "a running task still owns the worktree");
  const stopped = await runner.stopRun(run.runId);
  assert.equal(stopped.statusCode, 503);
  assert.equal(stopped.run?.status, "stopped");
  assert.equal(stopped.run?.longTasks?.[0].status, "running");
  assert.equal((await clean(true, before.confirmationId)).code, "WORKTREE_BUSY", "task has not exited after stopping the run");
  assert.ok(fs.existsSync(backend) && fs.existsSync(frontend));
  canStop = true;
  assert.equal((await runner.stopRun(run.runId)).statusCode, 200);
  assert.equal((await clean(true, before.confirmationId)).ok, true);
  assert.ok(!fs.existsSync(backend) && !fs.existsSync(frontend));

  const next = await finalReviewFixture(t, {
    launchLongTask: async () => assert.fail("cleanup must block dispatch"),
  });
  const cleaning = next.clean();
  assert.equal((await next.start()).statusCode, 409, "worktree removal already holds the project lock");
  assert.equal((await cleaning).ok, true);
});

test("snapshot combines Git state, topology, staged edits, unstaged edits and role overlap", async (t) => {
  const f = await fixture(t);
  const [backend, frontend] = await Promise.all([f.create("wf_demo", "backend"), f.create("wf_demo", "frontend")]);
  f.runs.push({
    runId: "wf_demo", projectSlug: "project", projectRoomId: "room_project", projectRoot: f.projectRoot,
    task: "实施提案 20261218-1136：命名与工作树体检", status: "running",
    worktrees: { backend, frontend }, stages: { backend: { activeSubRoomId: "room_backend" } },
  } as WorkflowRunState);
  fs.writeFileSync(path.join(f.projectRoot, "main.txt"), "main \n");
  const mainHead = await f.record(f.projectRoot, "refs/heads/main", "主干改动", f.baseCommit);
  fs.writeFileSync(path.join(backend.path, "中文 空格.txt"), "after\n");
  await f.git(backend.path, "add", "--", "中文 空格.txt");
  fs.writeFileSync(path.join(frontend.path, "中文 空格.txt"), "other\n");
  fs.unlinkSync(path.join(backend.path, "delete.txt"));
  await f.git(backend.path, "mv", "--", "rename.txt", "renamed.txt");
  fs.writeFileSync(path.join(backend.path, "new.txt"), "第一行\n第二行");
  fs.writeFileSync(path.join(backend.path, "binary.bin"), Buffer.from([0, 255]));
  fs.writeFileSync(path.join(backend.path, ".env"), "fixture\n");

  const [overview, repeated, detail] = await Promise.all([f.health.overview(), f.health.overview(f.projectRoot), f.health.details("wf_demo")]);
  const [project] = overview.projects;
  assert.strictEqual(project, repeated.projects[0], "Concurrent callers share the probe result");
  assert.deepEqual(project.warnings, []);
  assert.deepEqual(project.items, detail.items);
  assert.equal(project.mainRepo.headCommit?.hash, mainHead);
  assert.equal(project.mainRepo.mainDirtyCount, 0);
  assert.equal(project.trunkCommits.find((commit) => commit.hash === f.baseCommit)?.behindMainCount, 1);
  const [item] = project.items;
  assert.equal(item.displayTitle, "命名与工作树体检");
  assert.equal(item.stageSubRoomId, "room_backend");
  assert.equal(item.registeredInGit, true);
  assert.equal(item.aheadCount, 0);
  assert.equal(item.dirtyCount, 7);
  assert.equal(item.healthState, "running");
  assert.deepEqual(item.overlappingFiles, ["中文 空格.txt"]);
  const changes = Object.fromEntries(item.changedFiles.map((change) => [change.path, [change.status, change.additions, change.deletions]]));
  assert.deepEqual(changes, {
    "中文 空格.txt": ["M", 1, 1], "delete.txt": ["D", 0, 1], "rename.txt": ["D", 0, 1],
    "renamed.txt": ["A", 1, 0], "new.txt": ["?", 2, 0], "binary.bin": ["?", null, null],
  });
});

test("diff is bounded by bytes and rejects sensitive, unrelated and symlink paths", async (t) => {
  const f = await fixture(t);
  const backend = await f.create("wf_diff", "backend");
  f.runs.push({
    runId: "wf_diff", projectSlug: "project", projectRoot: f.projectRoot,
    worktrees: { backend, frontend: null },
  } as WorkflowRunState);
  const read = (file?: string) => f.health.diff("wf_diff", "backend", file);
  fs.writeFileSync(path.join(backend.path, "中文 空格.txt"), "行内变更\n".repeat(10000));
  fs.writeFileSync(path.join(backend.path, "new.txt"), "未跟踪\n");
  const unrelated = path.join(backend.path, "unrelated-large.txt");
  fs.writeFileSync(unrelated, "");
  fs.truncateSync(unrelated, 8 * 1024 * 1024);
  fs.writeFileSync(path.join(backend.path, ".env"), "fixture\n");
  fs.symlinkSync(path.join(backend.path, ".env"), path.join(backend.path, "link"));
  fs.writeFileSync(path.join(backend.path, "binary"), Buffer.from([65, 0, 66]));
  const before = fs.readFileSync(await f.git(backend.path, "rev-parse", "--path-format=absolute", "--git-path", "index"));
  const open = t.mock.method(fs.promises, "open");
  const diff = await read("中文 空格.txt");
  assert.equal(open.mock.callCount(), 0, "tracked preview cannot open unrelated untracked files");
  assert.equal(diff.truncated, true);
  assert.ok(Buffer.byteLength(diff.diff, "utf8") <= 65536);
  assert.ok(!diff.diff.includes("�"));
  assert.match(diff.diff, /-before\n\+行内变更/);
  assert.match((await read("new.txt")).diff, /--- \/dev\/null\n\+\+\+ b\/new.txt[\s\S]*\+未跟踪/);
  assert.deepEqual(open.mock.calls.map(({ arguments: [file] }) => file), [path.join(backend.path, "new.txt")]);
  open.mock.restore();
  assert.deepEqual(await read("binary"), {
    runId: "wf_diff", role: "backend", file: "binary", binary: true, diff: "", truncated: false,
  });
  for (const [file, code] of [["../x", "INVALID_ARGUMENT"], ["/etc/passwd", "INVALID_ARGUMENT"],
    ["..\\x", "INVALID_ARGUMENT"], [":(glob)*", "INVALID_ARGUMENT"], [".git/config", "INVALID_ARGUMENT"],
    [".env", "PATH_FORBIDDEN"], ["link", "PATH_FORBIDDEN"], ["normal.txt", "FILE_NOT_CHANGED"]]) {
    await assert.rejects(read(file), { code });
  }
  assert.ok(!(await read()).diff.includes(".env"));
  const after = fs.readFileSync(await f.git(backend.path, "rev-parse", "--path-format=absolute", "--git-path", "index"));
  assert.deepEqual(after, before);
});

test("done status requires verified merge ancestry and clean content", async (t) => {
  const f = await fixture(t);
  const backend = await f.create("wf_status", "backend");
  const run = {
    runId: "wf_status", projectSlug: "project", projectRoomId: "room_status", projectRoot: f.projectRoot,
    task: "验证清理状态", status: "done", worktrees: { backend, frontend: null }, stages: {},
  } as WorkflowRunState;
  f.runs.push(run);
  const item = async () => (await f.health.details(run.runId)).items[0];
  assert.equal((await item()).healthState, "merged_cleanable");
  fs.writeFileSync(path.join(backend.path, "new.txt"), "new\n");
  assert.equal((await item()).healthState, "stale_dirty");
  const head = await f.record(backend.path, `refs/heads/${backend.branch}`, "工作树提交", f.baseCommit);
  assert.equal((await item()).healthState, "awaiting_merge");
  assert.equal((await item()).aheadCount, 1);
  const preflight = await cleanupWorktreesForRun(run, {
    worktreeBaseDir: f.worktreeBaseDir, confirmations: f.health.confirmations,
  });
  assert.equal(preflight.failure?.code, "CONFIRMATION_REQUIRED");
  await f.git(f.projectRoot, "update-ref", "refs/heads/main", head);
  assert.equal((await item()).healthState, "merged_cleanable");
  assert.equal((await item()).aheadCount, 1);
  assert.equal((await item()).behindMainCount, 1);
  await f.git(f.projectRoot, "worktree", "remove", "--", backend.path);
  assert.equal((await item()).healthState, "missing_dir");
  assert.equal((await item()).dirtyCount, null);
});

test("an unresolved configured default branch never falls back to a feature branch", async (t) => {
  const f = await fixture(t);
  const backend = await f.create("wf_default", "backend");
  const run = {
    runId: "wf_default", projectSlug: "project", projectRoot: f.projectRoot, task: "主干识别", status: "done",
    stages: {}, worktrees: { backend, frontend: null },
  } as WorkflowRunState;
  f.runs.push(run);
  fs.writeFileSync(path.join(backend.path, "feature.txt"), "feature only\n");
  const feature = await f.record(backend.path, `refs/heads/${backend.branch}`, "Feature change", f.baseCommit);
  await f.git(f.projectRoot, "branch", "-m", "feature");
  await f.git(f.projectRoot, "update-ref", "refs/heads/feature", feature);
  await f.git(f.projectRoot, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");

  const [project] = (await f.health.overview()).projects;
  assert.equal(project.mainRepo.branch, null);
  assert.equal(project.mainRepo.headCommit, null);
  assert.match(project.warnings.join(" "), /无法确定仓库主干/);
  assert.equal(project.items[0].healthState, "stale_dirty");
  const cleanup = await cleanupWorktreesForRun(run, {
    worktreeBaseDir: f.worktreeBaseDir, confirmations: f.health.confirmations, force: true,
  });
  assert.equal(cleanup.failure?.code, "GIT_PROBE_FAILED");
  assert.ok(fs.existsSync(backend.path));
  run.worktrees.backend = null;
  await assert.rejects(f.health.cleanupOrphan(f.projectRoot, backend.path, true), { code: "GIT_PROBE_FAILED" });
  assert.ok(fs.existsSync(backend.path));
  run.worktrees.backend = backend;

  await f.git(f.projectRoot, "update-ref", "refs/remotes/origin/trunk", f.baseCommit);
  const [resolved] = (await f.health.overview()).projects;
  assert.equal(resolved.mainRepo.branch, "trunk");
  assert.equal(resolved.mainRepo.headCommit?.hash, f.baseCommit);
  assert.equal(resolved.items[0].healthState, "awaiting_merge");
});

test("orphan cleanup rechecks identity, protects active paths and handles duplicate requests", async (t) => {
  const f = await fixture(t);
  const backend = await f.create("wf_active", "backend");
  const orphan = await f.create("wf_orphan", "frontend");
  const empty = path.join(f.worktreeBaseDir, "project", "wf_empty");
  const retained = path.join(f.worktreeBaseDir, "project", "wf_nonempty");
  const symlink = path.join(f.worktreeBaseDir, "project", "wf_link");
  fs.mkdirSync(empty);
  fs.mkdirSync(retained);
  fs.writeFileSync(path.join(retained, "keep"), "fixture");
  fs.writeFileSync(path.join(orphan.path, "untracked"), "fixture");
  fs.symlinkSync(empty, symlink);
  f.runs.push({
    runId: "wf_active", projectSlug: "project", projectRoot: f.projectRoot, task: "活跃工作流", status: "running",
    stages: {}, worktrees: { backend, frontend: null },
  } as WorkflowRunState);
  const clean = (target: string, force = false, id?: string) => f.health.cleanupOrphan(f.projectRoot, target, force, id);
  const [project] = (await f.health.overview()).projects;
  assert.ok(project.orphans.some((item) => item.path === empty && item.kind === "empty_residual_dir"));
  assert.ok(project.orphans.some((item) => item.path === orphan.path && item.kind === "untracked_git_worktree"));
  assert.ok(!project.orphans.some((item) => [backend.path, retained, symlink].includes(item.path)));
  await assert.rejects(clean(f.projectRoot, true), { code: "PATH_FORBIDDEN" });
  await assert.rejects(clean(symlink, true), { code: "PATH_FORBIDDEN" });
  await assert.rejects(clean(backend.path, true), { code: "TARGET_CHANGED" });
  await assert.rejects(clean(retained, true), { code: "TARGET_CHANGED" });
  const tokenless = await orphanConfirmation(clean(orphan.path, true));
  assert.notEqual(await orphanConfirmation(clean(orphan.path, true)), tokenless);
  assert.notEqual(await orphanConfirmation(clean(orphan.path, true)), tokenless);
  const first = await orphanConfirmation(clean(orphan.path));
  fs.renameSync(path.join(orphan.path, "untracked"), path.join(orphan.path, "other-untracked"));
  const second = await orphanConfirmation(clean(orphan.path));
  const changed = await orphanConfirmation(clean(orphan.path, true, first));
  assert.equal(new Set([first, second, changed]).size, 3);
  assert.equal(fs.readFileSync(path.join(orphan.path, "other-untracked"), "utf8"), "fixture");
  assert.ok((await f.git(f.projectRoot, "worktree", "list", "--porcelain")).includes(orphan.path));
  const cleaning = clean(orphan.path, true, second);
  await assert.rejects(clean(orphan.path, true, second), { code: "WORKTREE_BUSY" });
  assert.equal((await cleaning).removedPath, orphan.path);
  await assert.rejects(clean(orphan.path, true, second), { code: "TARGET_CHANGED" });
  const oldEmpty = await orphanConfirmation(clean(empty, true));
  fs.renameSync(empty, path.join(f.root, "previous-empty"));
  fs.mkdirSync(empty);
  await assert.rejects(clean(empty, true, oldEmpty), { code: "TARGET_CHANGED" });
  assert.equal((await clean(empty)).kind, "empty_residual_dir");
  assert.ok(fs.existsSync(retained));
});

test("failed probes leave counts unknown and cannot be bypassed with force", async (t) => {
  const f = await fixture(t);
  const backend = await f.create("wf_broken", "backend");
  const run = {
    runId: "wf_broken", projectSlug: "project", projectRoot: f.projectRoot, task: "失效工作树", status: "done",
    stages: {}, worktrees: { backend, frontend: null },
  } as WorkflowRunState;
  f.runs.push(run);
  fs.writeFileSync(path.join(backend.path, "keep.txt"), "keep\n");
  const options = { worktreeBaseDir: f.worktreeBaseDir, confirmations: f.health.confirmations };
  const preflight = await cleanupWorktreesForRun(run, options);
  assert.ok(preflight.failure?.confirmationId);
  fs.writeFileSync(path.join(backend.path, ".git"), "gitdir: /missing/fixture\n");
  const result = await f.health.details(run.runId);
  assert.equal(result.items[0].healthState, "stale_dirty");
  assert.equal(result.items[0].dirtyCount, null);
  assert.ok(result.warnings.length > 0);
  const cleanup = await cleanupWorktreesForRun(run, { ...options, force: true, confirmationId: preflight.failure.confirmationId });
  assert.equal(cleanup.failure?.code, "GIT_PROBE_FAILED");
  assert.ok(fs.existsSync(backend.path));
  run.worktrees.backend = null;
  await assert.rejects(f.health.cleanupOrphan(f.projectRoot, backend.path, true), { code: "GIT_PROBE_FAILED" });
  assert.ok(fs.existsSync(backend.path));
});

test("empty parents can be inventoried for terminal runs whose registered role is missing", async (t) => {
  const f = await fixture(t);
  const backend = await f.create("wf_residual", "backend");
  const parent = path.dirname(backend.path);
  await f.git(f.projectRoot, "worktree", "remove", "--", backend.path);
  const run = {
    runId: "wf_residual", projectSlug: "project", projectRoot: f.projectRoot, task: "空目录体检", status: "running",
    stages: {}, worktrees: { backend, frontend: null },
  } as WorkflowRunState;
  f.runs.push(run);
  assert.deepEqual((await f.health.overview()).projects[0].orphans, []);
  run.status = "done";
  assert.deepEqual((await f.health.overview()).projects[0].orphans, [
    { kind: "empty_residual_dir", path: parent, branch: null },
  ]);
  const release = f.health.reserve([backend.path]);
  assert.deepEqual((await f.health.overview()).projects[0].orphans, []);
  release();
  assert.equal((await f.health.cleanupOrphan(f.projectRoot, parent)).ok, true);
});

test("a timed out Git probe returns 504 and releases the project for a fresh request", async (t) => {
  const f = await fixture(t);
  const backend = await f.create("wf_timeout", "backend");
  f.runs.push({
    runId: "wf_timeout", projectSlug: "project", projectRoot: f.projectRoot, task: "超时测试", status: "running",
    worktrees: { backend, frontend: null }, stages: {},
  } as WorkflowRunState);
  const bin = path.join(f.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  try {
    const [snapshot] = await Promise.all([
      f.health.overview(),
      assert.rejects(f.health.diff("wf_timeout", "backend"), { code: "GIT_TIMEOUT", status: 504 }),
    ]);
    assert.ok(snapshot.projects[0].warnings.some((warning) => warning.includes("5 秒")));
  } finally {
    process.env.PATH = previous;
  }
  assert.equal((await f.health.details("wf_timeout")).items[0].dirtyCount, 0);
});
