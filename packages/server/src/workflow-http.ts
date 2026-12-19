import http from "node:http";
import type { SopKernel, WorkflowModelCandidate, WorkflowStageId } from "@chat-sop/sop-kernel";
import type { Context, Hono } from "hono";
import type { WorkflowRunner } from "./workflow-runner.js";
import type { WorkflowWorktreeHealth } from "./workflow-worktree-health.js";
import { gitProbeFailed, invalidWorktreeArgument, WorktreeRequestError } from "./workflow-worktree-git.js";

const LONG_TASKS_PATH = "/api/workflows/runs/:runId/longtasks";

export class WorkflowStartConflictError extends Error {}

export function mountWorkflowLongTaskRoutes(app: Hono, runner: Pick<WorkflowRunner, "probeRunLongTasks">): void {
  // Loopback is transport, not a room identity. Mutations use the authenticated MCP tool.
  app.post(LONG_TASKS_PATH, (c) => c.json({ ok: false, error: "Use the room-scoped workflow tool to start a long task." }, 403));
  app.post(`${LONG_TASKS_PATH}/:taskId/stop`, (c) => c.json({ ok: false, error: "Use the room-scoped workflow tool to stop a long task." }, 403));
  app.get(LONG_TASKS_PATH, async (c) => {
    const result = await runner.probeRunLongTasks(c.req.param("runId"));
    return c.json(result, result.statusCode as 200);
  });
}

export function mountWorkflowStartRoute(
  app: Hono,
  runner: Pick<WorkflowRunner, "startRun">,
  kernel: Pick<SopKernel, "listRooms">,
): void {
  app.post("/api/workflows/runs", async (c) => {
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const projectRoomId = typeof body.projectRoomId === "string" ? body.projectRoomId.trim() : "";
    const projectRoot = typeof body.projectRoot === "string" ? body.projectRoot.trim() : "";
    const task = typeof body.task === "string" ? body.task.trim() : "";
    if (!projectRoomId || !projectRoot || !task) {
      return c.json({ error: "projectRoomId, projectRoot, and task are required" }, 400);
    }
    if (body.title !== undefined && typeof body.title !== "string") {
      return c.json({ error: "title must be a string" }, 400);
    }
    const { hostAccess, extraAllowedDirectories, reviewLoopbackUrls } = body;
    if (hostAccess !== undefined && typeof hostAccess !== "boolean") {
      return c.json({ error: "hostAccess must be a boolean" }, 400);
    }
    if (extraAllowedDirectories !== undefined && (
      !Array.isArray(extraAllowedDirectories) || extraAllowedDirectories.some((entry) => typeof entry !== "string")
    )) {
      return c.json({ error: "extraAllowedDirectories must be an array of paths" }, 400);
    }
    if (reviewLoopbackUrls !== undefined && (
      !Array.isArray(reviewLoopbackUrls) || reviewLoopbackUrls.some((entry) => typeof entry !== "string")
    )) {
      return c.json({ error: "reviewLoopbackUrls must be an array of URLs" }, 400);
    }
    try {
      const run = await runner.startRun({
        repairParallelMode: body.repairParallelMode,
        sharedContractPaths: body.sharedContractPaths,
        botInterventionAfterRound: body.botInterventionAfterRound,
        maxTotalRepairRounds: body.maxTotalRepairRounds,
        maxConsecutiveStagnantBotInterventions: body.maxConsecutiveStagnantBotInterventions,
        maxBotInterventions: body.maxBotInterventions,
        projectRoomId,
        projectRoot,
        task,
        constraints: typeof body.constraints === "string" ? body.constraints : undefined,
        title: body.title,
        proposalId: typeof body.proposalId === "string" ? body.proposalId : undefined,
        profile: typeof body.profile === "string" ? body.profile : undefined,
        hostAccess,
        extraAllowedDirectories,
        reviewLoopbackUrls,
        useWorktree: typeof body.useWorktree === "boolean" ? body.useWorktree : undefined,
        baseRef: typeof body.baseRef === "string" ? body.baseRef : undefined,
        maxRounds: typeof body.maxRounds === "number" ? body.maxRounds : undefined,
        gateMode: body.gateMode === "human" || body.gateMode === "bot-auto" ? body.gateMode : undefined,
        notificationMode:
          body.notificationMode === "quiet" || body.notificationMode === "verbose"
            ? body.notificationMode
            : undefined,
        maxBotAutoHostReReviews:
          typeof body.maxBotAutoHostReReviews === "number" ? body.maxBotAutoHostReReviews : undefined,
        maxBotAutoGateRounds:
          typeof body.maxBotAutoGateRounds === "number" ? body.maxBotAutoGateRounds : undefined,
        maxBotAutoHandoffRetries:
          typeof body.maxBotAutoHandoffRetries === "number" ? body.maxBotAutoHandoffRetries : undefined,
        maxBotAutoLongTaskContinues:
          typeof body.maxBotAutoLongTaskContinues === "number" ? body.maxBotAutoLongTaskContinues : undefined,
        skillMode: body.skillMode === "replace" || body.skillMode === "append" ? body.skillMode : undefined,
        skills:
          body.skills && typeof body.skills === "object" && !Array.isArray(body.skills)
            ? (body.skills as Record<string, string[] | { available?: string[]; required?: string[] }>)
            : undefined,
        skipFrontend: typeof body.skipFrontend === "boolean" ? body.skipFrontend : undefined,
        skipBackend: typeof body.skipBackend === "boolean" ? body.skipBackend : undefined,
        models:
          body.models && typeof body.models === "object"
            ? (body.models as Partial<Record<WorkflowStageId, WorkflowModelCandidate>>)
            : undefined,
      });
      return c.json({ run, rooms: kernel.listRooms() }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = err instanceof WorkflowStartConflictError ? 409 : 400;
      return c.json({ error: msg }, status);
    }
  });
}

export function mountWorkflowFinalizeRoute(
  app: Hono,
  runner: Pick<WorkflowRunner, "finalizeRun">,
  kernel: Pick<SopKernel, "listRooms">,
): void {
  app.post("/api/workflows/runs/:runId/finalize", async (c) => {
    const invalid = (message: string) =>
      c.json({ ok: false, statusCode: 400, code: "INVALID_ARGUMENT", message }, 400);
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return invalid("总审请求必须为 JSON 对象。");
    }
    const fields = body as Record<string, unknown>;
    const { action, instruction, force, confirmationId } = fields;
    const runId = c.req.param("runId");
    const respond = async (input: Parameters<WorkflowRunner["finalizeRun"]>[0]) => {
      const res = await runner.finalizeRun(input);
      return c.json({ ...res, rooms: kernel.listRooms() }, res.statusCode as 200);
    };
    if (action === "approve_and_merge" || action === "retry_merge" ||
        action === "mark_merged" || action === "mark_discarded") {
      const allowed: readonly string[] = {
        approve_and_merge: ["policy", "mergeInstruction"],
        retry_merge: ["mergeInstruction"],
        mark_merged: ["mergedCommits", "targetBranch", "summary"],
        mark_discarded: [],
      }[action];
      if (Object.keys(fields).some((key) => key !== "action" && !allowed.includes(key))) {
        return invalid("请求包含此总审动作不接受的字段。");
      }
      const { policy, mergeInstruction, mergedCommits, targetBranch, summary } = fields;
      const validText = (value: unknown, limit: number) =>
        value === undefined || (typeof value === "string" && value.length <= limit && !value.includes("\0"));
      if ((policy !== undefined && policy !== "auto_p2_then_merge" && policy !== "merge_only") ||
          !validText(mergeInstruction, 4000) || !validText(summary, 4000) || !validText(targetBranch, 255) ||
          (mergedCommits !== undefined && (!Array.isArray(mergedCommits) || mergedCommits.length > 16 ||
            !mergedCommits.every((hash) => typeof hash === "string" && /^[0-9a-f]{4,64}$/i.test(hash))))) {
        return invalid("交付请求包含无效的策略、文本或提交哈希。");
      }
      return respond({ ...fields, runId, action });
    }
    if (action !== "mark_done" && action !== "request_changes" && action !== "cleanup_worktrees") {
      return invalid("总审动作无效。");
    }
    const cleanup = action === "cleanup_worktrees";
    if (cleanup) c.header("Cache-Control", "no-store");
    if (force !== undefined && typeof force !== "boolean") {
      if (cleanup) return worktreeError(c, invalidWorktreeArgument("force 必须为布尔值。"));
      return c.json({ ok: false, error: "force must be a boolean" }, 400);
    }
    const validLegacyText = (value: unknown, limit: number) =>
      value === undefined || (typeof value === "string" && value.length <= limit && !value.includes("\0"));
    if (!validLegacyText(instruction, 4000)) {
      return invalid("instruction 必须为长度不超过 4000 且不含 NUL 的字符串。");
    }
    if (action === "request_changes" && !(typeof instruction === "string" && instruction.trim())) {
      return invalid("追加返修必须在 instruction 中写明修改要求。");
    }
    if (cleanup && confirmationId !== undefined &&
        (typeof confirmationId !== "string" || confirmationId.includes("\0"))) {
      return worktreeError(c, invalidWorktreeArgument("confirmationId 必须为不含 NUL 的字符串。"));
    }
    return respond({
      runId, action,
      instruction: typeof instruction === "string" ? instruction : undefined,
      force,
      ...(cleanup && typeof confirmationId === "string" ? { confirmationId } : {}),
    });
  });
}

function worktreeError(c: Context, error: unknown) {
  const failure = error instanceof WorktreeRequestError ? error : gitProbeFailed();
  return c.json(failure.toResponse(), failure.status);
}

export function mountWorkflowWorktreeRoutes(app: Hono, health: WorkflowWorktreeHealth): void {
  app.get("/api/workflows/worktrees", async (c) => {
    c.header("Cache-Control", "no-store");
    try { return c.json(await health.overview(c.req.query("projectRoot"))); }
    catch (error) { return worktreeError(c, error); }
  });
  app.get("/api/workflows/runs/:runId/worktrees", async (c) => {
    c.header("Cache-Control", "no-store");
    try { return c.json(await health.details(c.req.param("runId"))); }
    catch (error) { return worktreeError(c, error); }
  });
  app.get("/api/workflows/runs/:runId/worktrees/:role/diff", async (c) => {
    c.header("Cache-Control", "no-store");
    try { return c.json(await health.diff(c.req.param("runId"), c.req.param("role"), c.req.query("file"))); }
    catch (error) { return worktreeError(c, error); }
  });
  app.post("/api/workflows/worktrees/cleanup-empty-dirs", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const body: unknown = await c.req.json().catch(() => undefined);
      if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || !("projectRoot" in body)) {
        throw invalidWorktreeArgument("请求体仅接受 projectRoot。");
      }
      return c.json(await health.cleanupEmptyDirs(body.projectRoot));
    } catch (error) { return worktreeError(c, error); }
  });
  app.post("/api/workflows/worktrees/cleanup-orphan", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const body: unknown = await c.req.json().catch(() => undefined);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw invalidWorktreeArgument("请求体必须为 JSON 对象。");
      const { projectRoot, targetPath, force, confirmationId } = body as Record<string, unknown>;
      if (force !== undefined && typeof force !== "boolean") throw invalidWorktreeArgument("force 必须为布尔值。");
      if (confirmationId !== undefined && typeof confirmationId !== "string") {
        throw invalidWorktreeArgument("confirmationId 必须为字符串。");
      }
      return c.json(await health.cleanupOrphan(projectRoot, targetPath, force, confirmationId));
    } catch (error) { return worktreeError(c, error); }
  });
}

export const MAX_REVIEW_LOOPBACK_URLS = 8;

export function parseReviewLoopbackUrl(target: unknown, controlPlanePorts?: ReadonlySet<number>): URL {
  const invalid = "审阅核验仅允许无凭据的 HTTP 回环地址。";
  if (typeof target !== "string") throw new Error(invalid);
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new Error(invalid);
  }
  // Pin localhost to a numeric address instead of consulting DNS or /etc/hosts.
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  if (url.protocol !== "http:" || url.username || url.password || url.hash ||
    (url.hostname !== "[::1]" && !/^127(?:\.\d{1,3}){3}$/.test(url.hostname))) {
    throw new Error(invalid);
  }
  const port = Number(url.port || 80);
  if (port === 3789 || controlPlanePorts?.has(port)) {
    throw new Error("禁止核验 Tedcub 控制面端口。");
  }
  return url;
}

export type LoopbackRequest = (url: URL, options: { method: "GET"; signal: AbortSignal }) => Promise<number>;

const requestLoopbackStatus: LoopbackRequest = (url, options) => new Promise((resolve, reject) => {
  // Direct TCP to the validated IP. node:http does not follow redirects.
  const request = http.get(url, { ...options, agent: false }, (response) => {
    resolve(response.statusCode ?? 0);
    response.destroy();
  });
  request.once("error", reject);
});

export async function probeWorkflowReviewUrl(url: URL, request = requestLoopbackStatus): Promise<string> {
  try {
    const status = await request(url, { method: "GET", signal: AbortSignal.timeout(2500) });
    return `${url.href} HTTP ${status}`;
  } catch {
    return `${url.href} 核验失败`;
  }
}
