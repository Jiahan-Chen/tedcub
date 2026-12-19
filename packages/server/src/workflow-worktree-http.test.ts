import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { mountWorkflowFinalizeRoute, mountWorkflowStartRoute, mountWorkflowWorktreeRoutes } from "./workflow-http.js";
import { cleanupConfirmationRequired } from "./workflow-worktree-git.js";
import { WorkflowWorktreeHealth } from "./workflow-worktree-health.js";

const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("worktree HTTP routes validate requests and return structured errors", async () => {
  const app = new Hono();
  const health = new WorkflowWorktreeHealth(() => []);
  mountWorkflowWorktreeRoutes(app, health);
  const base = "/api/workflows";
  const overview = await app.request(`${base}/worktrees`);
  assert.equal(overview.status, 200);
  assert.equal(overview.headers.get("Cache-Control"), "no-store");
  assert.deepEqual((await overview.json()).projects, []);
  const cases = [
    [`${base}/worktrees?projectRoot=relative`, 400, "INVALID_ARGUMENT"],
    [`${base}/worktrees?projectRoot=/unknown`, 403, "PATH_FORBIDDEN"],
    [`${base}/runs/wf_missing/worktrees`, 404, "RUN_NOT_FOUND"],
    [`${base}/runs/wf_missing/worktrees/summary/diff`, 400, "INVALID_ARGUMENT"],
    [`${base}/runs/wf_missing/worktrees/backend/diff?file=%2e%2e%2fsecret`, 400, "INVALID_ARGUMENT"],
  ] as const;
  for (const [url, status, code] of cases) {
    const response = await app.request(url);
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
  }
  const body = { projectRoot: "/unknown", targetPath: "/unknown/backend", force: "false" };
  const cleanup = `${base}/worktrees/cleanup-orphan`;
  assert.equal((await app.request(cleanup, post(body))).status, 400);
  assert.equal((await app.request(cleanup, post({ ...body, force: true }))).status, 403);
  assert.equal((await app.request(cleanup, post(null))).status, 400);
  assert.equal((await app.request(cleanup)).status, 404);
});

test("bulk empty-directory cleanup accepts only the project root and returns no-store", async (t) => {
  const app = new Hono();
  const health = new WorkflowWorktreeHealth(() => []);
  mountWorkflowWorktreeRoutes(app, health);
  const url = "/api/workflows/worktrees/cleanup-empty-dirs";
  for (const body of [null, [], {}, { projectRoot: "relative" }, { projectRoot: "/known", force: false },
    { projectRoot: "/known", targetPath: "/anything" }, { projectRoot: "/known", confirmationId: "extra" }]) {
    const response = await app.request(url, post(body));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "INVALID_ARGUMENT");
  }
  assert.equal((await app.request(url, post({ projectRoot: "/unknown" }))).status, 403);
  const result = { ok: true as const, removedCount: 0, removedPaths: [], skippedCount: 0, warnings: [] };
  t.mock.method(health, "cleanupEmptyDirs", async (root: unknown) => {
    assert.equal(root, "/known");
    return result;
  });
  const response = await app.request(url, post({ projectRoot: "/known" }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), result);
});

test("both cleanup routes return and accept confirmation IDs with strict JSON types", async (t) => {
  const app = new Hono();
  const health = new WorkflowWorktreeHealth(() => []);
  const orphan = t.mock.method(health, "cleanupOrphan", async (root: unknown, target: unknown, force?: boolean, id?: string) => {
    assert.equal(root, "/project");
    assert.equal(target, "/managed/project/wf_cleanup");
    if (!force) {
      assert.equal(id, undefined);
      throw cleanupConfirmationRequired("orphan-id", ["未提交"]);
    }
    assert.equal(id, "orphan-id");
    return { ok: true, removedPath: String(target), kind: "empty_residual_dir", warnings: [] };
  });
  mountWorkflowWorktreeRoutes(app, health);
  mountWorkflowFinalizeRoute(app, {
    async finalizeRun({ action, force, confirmationId }) {
      if (action === "mark_done") {
        assert.equal(confirmationId, undefined);
        return { ok: true, statusCode: 200, message: "完成" };
      }
      if (!force) {
        assert.equal(force, false);
        assert.equal(confirmationId, undefined);
        const failure = cleanupConfirmationRequired("run-id", ["backend 未提交"]);
        return { ...failure.toResponse(), statusCode: failure.status };
      }
      assert.equal(confirmationId, "run-id");
      return { ok: true, statusCode: 200, message: "已清理" };
    },
  }, { listRooms: () => [] });
  const cleanup = "/api/workflows/worktrees/cleanup-orphan";
  const payload = { projectRoot: "/project", targetPath: "/managed/project/wf_cleanup" };
  const first = await app.request(cleanup, post(payload));
  assert.equal(first.status, 409);
  assert.equal(first.headers.get("Cache-Control"), "no-store");
  const orphanResponse = await first.json();
  assert.deepEqual(orphanResponse, cleanupConfirmationRequired("orphan-id", ["未提交"]).toResponse());
  assert.equal((await app.request(cleanup, post({ ...payload, force: true, confirmationId: orphanResponse.confirmationId }))).status, 200);
  const finalize = "/api/workflows/runs/wf_x/finalize";
  const action = { action: "cleanup_worktrees" };
  for (const invalid of [{ force: "false" }, { confirmationId: 1 }, { confirmationId: null }]) {
    for (const [route, fields] of [[cleanup, payload], [finalize, action]] as const) {
      const response = await app.request(route, post({ ...fields, ...invalid }));
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, "INVALID_ARGUMENT");
    }
  }
  assert.equal(orphan.mock.callCount(), 2);
  const guarded = await app.request(finalize, post({ ...action, force: false }));
  assert.equal(guarded.status, 409);
  assert.equal(guarded.headers.get("Cache-Control"), "no-store");
  const finalizeResponse = await guarded.json();
  assert.deepEqual(finalizeResponse, {
    ...cleanupConfirmationRequired("run-id", ["backend 未提交"]).toResponse(), statusCode: 409, rooms: [],
  });
  assert.equal((await app.request(finalize, post({ ...action, force: true, confirmationId: finalizeResponse.confirmationId }))).status, 200);
  assert.equal((await app.request(finalize, post({ action: "mark_done", confirmationId: false }))).status, 200);
});

test("HTTP start rejects nonstring titles before calling the runner", async () => {
  const app = new Hono();
  mountWorkflowStartRoute(app, {
    async startRun() { throw new Error("Runner must not be called"); },
  }, { listRooms: () => [] });
  const response = await app.request("/api/workflows/runs", post({
    projectRoomId: "room", projectRoot: "/project", task: "verify", title: false,
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "title must be a string" });
});
