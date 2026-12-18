import http from "node:http";
import type { SopKernel, WorkflowModelCandidate, WorkflowStageId } from "@chat-sop/sop-kernel";
import type { Hono } from "hono";
import type { WorkflowRunner } from "./workflow-runner.js";

const LONG_TASKS_PATH = "/api/workflows/runs/:runId/longtasks";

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
      const status = msg.includes("已有一个") || msg.includes("单写互斥") ? 409 : 400;
      return c.json({ error: msg }, status);
    }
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
