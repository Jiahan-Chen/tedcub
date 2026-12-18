import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SopKernel, type WorkflowRunState, type WorkflowStreamEvent } from "@chat-sop/sop-kernel";
import { executeWorkflowTool } from "@chat-sop/harness-pi";
import { Hono } from "hono";
import { mountWorkflowStartRoute } from "./workflow-http.js";
import {
  createWorkflowProposalResolver,
  deriveWorkflowShortTitle,
  formatWorkflowDisplayLabel,
  resolveWorkflowProposal,
  toWorkflowRunView,
} from "./workflow-proposal-resolver.js";
import { WorkflowRunner } from "./workflow-runner.js";
import { WorkflowRunStore } from "./workflow-store.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tedcub-proposal-test-")));
  const directory = path.join(root, "proposals");
  const previous = process.env.TEDCUB_PROPOSALS_DIR;
  process.env.TEDCUB_PROPOSALS_DIR = directory;
  fs.mkdirSync(directory);
  t.after(() => {
    if (previous === undefined) delete process.env.TEDCUB_PROPOSALS_DIR;
    else process.env.TEDCUB_PROPOSALS_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, directory };
}

test("proposal index wins, invalidates on changes and rejects symlink paths", (t) => {
  const { root, directory } = fixture(t);
  const index = path.join(directory, "INDEX.md");
  const proposalPath = path.join(directory, "20261218-1136.md");
  fs.writeFileSync(proposalPath, "# 提案：文件标题\n");
  fs.writeFileSync(index, "| `20261218-1136` | [索引中文标题](20261218-1136.md) |\n");
  const resolveBatch = createWorkflowProposalResolver();
  assert.deepEqual(resolveBatch("20261218-1136"), { proposalTitle: "索引中文标题", proposalPath });
  fs.writeFileSync(index, "| `20261218-1136` | [替换后的中文标题](20261218-1136.md) |\n");
  assert.equal(resolveBatch("20261218-1136").proposalTitle, "索引中文标题");
  assert.equal(resolveWorkflowProposal("20261218-1136").proposalTitle, "替换后的中文标题");
  const outside = path.join(root, "outside.md");
  fs.writeFileSync(outside, "# 私有标题\n");
  fs.unlinkSync(proposalPath);
  fs.symlinkSync(outside, proposalPath);
  assert.deepEqual(resolveWorkflowProposal("20261218-1136"), { proposalTitle: "替换后的中文标题" });
  fs.unlinkSync(index);
  assert.deepEqual(resolveWorkflowProposal("20261218-1136"), {});
  assert.deepEqual(resolveWorkflowProposal("../outside"), {});
});

test("fallback reads only the first 40 lines and cleans readable titles", (t) => {
  const { directory } = fixture(t);
  const proposalPath = path.join(directory, "fallback.md");
  fs.writeFileSync(proposalPath, "\n".repeat(40) + "# 提案：第 41 行标题\n");
  assert.deepEqual(resolveWorkflowProposal("fallback"), { proposalPath });
  fs.writeFileSync(proposalPath, "\n".repeat(39) + "# 提案: 第 40 行标题\n");
  assert.deepEqual(resolveWorkflowProposal("fallback"), { proposalTitle: "第 40 行标题", proposalPath });
  assert.equal(deriveWorkflowShortTitle("请执行以下任务：\n实施工作树体检。详细要求"), "工作树体检");
  assert.equal(deriveWorkflowShortTitle("实施提案 20261218-1136"), "");
  assert.equal(deriveWorkflowShortTitle("按提案 20261218-1136-tedcub-workflow-semantic-naming-and-worktree-viz：工作树体检"), "工作树体检");
  assert.equal(deriveWorkflowShortTitle("请实现：筛选器"), "筛选器");
  assert.equal(deriveWorkflowShortTitle("实施已批准定稿提案 20261218-1136（高优快修）：修复标题解析", "备用"), "修复标题解析");
  assert.equal(deriveWorkflowShortTitle("", "提案中文标题"), "提案中文标题");
  const view = toWorkflowRunView({ runId: "wf_title", title: "🧪".repeat(30), task: "备用" } as WorkflowRunState);
  assert.equal(view.displayTitle, "🧪".repeat(24));
  assert.equal(formatWorkflowDisplayLabel({ ...view, proposalTitle: view.displayTitle }), `《${view.title}》（wf_title）`);
});

test("historical short proposal IDs resolve only when the index identifies one match", (t) => {
  const { directory } = fixture(t);
  const proposalPath = path.join(directory, "20261218-1322-gate.md");
  const index = path.join(directory, "INDEX.md");
  fs.writeFileSync(proposalPath, "# 原文件标题\n");
  fs.writeFileSync(index, "| `20261218-1322-gate` | [工作流全 Bot 关口](20261218-1322-gate.md) |\n");
  assert.deepEqual(resolveWorkflowProposal("20261218-1322"), { proposalTitle: "工作流全 Bot 关口", proposalPath });
  fs.appendFileSync(index, "| `20261218-1322-other` | [另一份提案](20261218-1322-other.md) |\n");
  assert.deepEqual(resolveWorkflowProposal("20261218-1322"), {});
  fs.writeFileSync(path.join(directory, "20261218-1322.md"), "# 短号精确匹配\n");
  assert.equal(resolveWorkflowProposal("20261218-1322").proposalTitle, "短号精确匹配");
});

test("legacy reads and snapshots project title fields without changing the ledger", (t) => {
  const { root, directory } = fixture(t);
  fs.writeFileSync(path.join(directory, "legacy.md"), "# 提案：历史工作流提案标题\n");
  const run = {
    runId: "wf_legacy", projectSlug: "project", projectRoomId: "room_fixture",
    projectRoot: root, schemaVersion: 1, status: "done", revision: 3, proposalId: "legacy",
    task: "实施提案 legacy：整理历史工作流。后续要求", activeGate: null, reviews: [],
    profileName: "default", currentRound: 1, options: { maxRounds: 2 }, stages: {},
  } as unknown as WorkflowRunState;
  const store = new WorkflowRunStore(root);
  const ledger = store.saveRun(run);
  const before = fs.readFileSync(ledger);
  const runner = new WorkflowRunner({ dataDir: root, kernel: new SopKernel({ dataDir: root, rolloverSoftTokenLimit: 200_000, rolloverWindowTurns: 8 }) });
  t.after(() => runner.dispose());
  const item = runner.getRun(run.runId);
  assert.equal(item?.displayTitle, "整理历史工作流");
  assert.equal(item?.proposalTitle, "历史工作流提案标题");
  assert.equal(item?.proposalPath, path.join(directory, "legacy.md"));
  assert.deepEqual(runner.listRuns().runs, [item]);
  const events: WorkflowStreamEvent[] = [];
  const unsubscribe = runner.subscribe(({ event }) => events.push(event), { lastEventId: -5 });
  unsubscribe();
  const event = events[0];
  assert.equal(event.type, "workflow_snapshot");
  assert.deepEqual(event.runs, [item]);
  assert.equal(runner.getGlobalRevision(), 3);
  assert.deepEqual(fs.readFileSync(ledger), before);
  assert.equal(store.loadRun("project", run.runId)?.title, undefined);
});

test("HTTP and tool start project the same title through SSE, child rooms, status and list", async (t) => {
  const { root, directory } = fixture(t);
  fs.writeFileSync(path.join(directory, "semantic.md"), "# 提案：全链路命名提案\n");
  const kernel = new SopKernel({ dataDir: root, rolloverSoftTokenLimit: 200_000, rolloverWindowTurns: 8 });
  const room = kernel.createRoom({ name: "项目母房", kind: "direct" });
  const runner = new WorkflowRunner({
    dataDir: root, kernel,
    executeTurn: async () => ({ ok: true, text: "fixture" }),
  });
  t.after(() => runner.dispose());
  const app = new Hono();
  mountWorkflowStartRoute(app, runner, kernel);
  const task = "实施该任务。请保留更多说明";
  const title = "工作流命名及工作树体检功能";
  const body = { projectRoomId: room.id, projectRoot: root, task, title, proposalId: "semantic", useWorktree: false, skipFrontend: true, notificationMode: "verbose" };
  const events: WorkflowStreamEvent[] = [];
  const unsubscribe = runner.subscribe(({ event }) => events.push(event));
  t.after(unsubscribe);
  const response = await app.request("/api/workflows/runs", { method: "POST", body: JSON.stringify(body) });
  assert.equal(response.status, 201);
  const { run } = await response.json();
  const conflict = await app.request("/api/workflows/runs", { method: "POST", body: JSON.stringify(body) });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /已有非 worktree 活跃工作流/);
  const invalid = await app.request("/api/workflows/runs", {
    method: "POST", body: JSON.stringify({ ...body, task: "" }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(run.displayTitle, title);
  assert.equal(run.proposalTitle, "全链路命名提案");
  assert.equal(run.proposalPath, path.join(directory, "semantic.md"));
  const event = events.find((value) => value.type === "workflow_run_updated");
  assert.equal(event?.type === "workflow_run_updated" && event.run.title, title);
  const settled = await runner.waitForSettled(run.runId, 5000);
  assert.ok(settled);
  assert.ok(kernel.listWorkflowSubRoomsForRun(run.runId).some((child) => child.name.includes(`${title} · #`)));
  const host = runner.createToolHost();
  const label = formatWorkflowDisplayLabel(run);
  assert.ok(kernel.getRoomMessagesWindow(room.id).messages.some((message) => message.content.includes(label)));
  assert.ok((await host.getRunStatus(run.runId)).summary.startsWith(label));
  assert.ok((await host.listRuns(room.id)).summary.includes(label));
  assert.equal((await runner.stopRun(run.runId)).ok, true);
  const malformed = await executeWorkflowTool(kernel, room.id, { ...body, action: "start", title: 42 }, host);
  assert.equal(malformed.ok, false);
  const result = await executeWorkflowTool(kernel, room.id, { ...body, action: "start" }, host);
  assert.equal(result.ok, true);
  assert.match(result.text, /《工作流命名及工作树体检功能》.*提案《全链路命名提案》/);
  const active = runner.listRuns(room.id).runs.find((item) => item.runId !== run.runId);
  assert.ok(active);
  await runner.waitForSettled(active.runId, 5000);
  await runner.stopRun(active.runId);
});
