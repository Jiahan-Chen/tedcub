import type {
  SopKernel,
  WorkflowGateChoice,
  WorkflowModelCandidate,
  WorkflowReviewOutput,
  WorkflowRunState,
  WorkflowSkillMode,
  WorkflowStageId,
  WorkflowStageSkillsInput,
} from "@chat-sop/sop-kernel";
import type { McpToolDefinition } from "./mcp-bridge.js";

export interface WorkflowStartToolRequest {
  projectRoomId: string;
  projectRoot: string;
  task: string;
  constraints?: string;
  proposalId?: string;
  title?: string;
  profile?: string;
  hostAccess?: boolean;
  extraAllowedDirectories?: string[];
  reviewLoopbackUrls?: string[];
  useWorktree?: boolean;
  baseRef?: string;
  maxRounds?: number;
  repairParallelMode?: unknown;
  sharedContractPaths?: unknown;
  botInterventionAfterRound?: unknown;
  maxTotalRepairRounds?: unknown;
  maxConsecutiveStagnantBotInterventions?: unknown;
  maxBotInterventions?: unknown;
  gateMode?: "bot-auto" | "human";
  notificationMode?: "quiet" | "verbose";
  maxBotAutoGateRounds?: number;
  maxBotAutoHostReReviews?: number;
  maxBotAutoHandoffRetries?: number;
  maxBotAutoLongTaskContinues?: number;
  skillMode?: WorkflowSkillMode;
  skills?: Partial<Record<WorkflowStageId, WorkflowStageSkillsInput>>;
  skipFrontend?: boolean;
  skipBackend?: boolean;
  models?: Partial<Record<WorkflowStageId, WorkflowModelCandidate>>;
}

export interface WorkflowToolHost {
  startRun(req: WorkflowStartToolRequest): Promise<{ ok: boolean; runId?: string; message: string; error?: string }>;
  inspectRun?(req: { runId: string; callerRoomId: string }): Promise<{ ok: boolean; statusCode: number; message: string; data?: unknown }>;
  pauseForIntervention?(req: { runId: string; callerRoomId: string; reason: string }): Promise<{ ok: boolean; statusCode: number; message: string; run?: unknown }>;
  getRunStatus(runId: string): { ok: boolean; summary: string; data?: unknown };
  listRuns(projectRoomId?: string): { ok: boolean; summary: string; data?: unknown };
  reportDelivery(req: {
    runId: string;
    callerRoomId: string;
    // The Runner validates raw tool arguments after checking room identity and authorization.
    attemptId?: unknown;
    deliveryStatus: unknown;
    targetBranch?: unknown;
    mergedCommits?: unknown;
    p2Handled?: unknown;
    verificationSummary?: unknown;
    blockedReason?: unknown;
    summary?: unknown;
  }): Promise<{ ok: boolean; statusCode: number; code?: string; message: string; run?: WorkflowRunState }>;
  answerGate(req: {
    callerRoomId: string;
    runId: string;
    gateId: string;
    choice: WorkflowGateChoice;
    /** Forced to "project-bot" by the tool layer so models can never spoof "human". */
    decidedBy: "project-bot";
    reason?: string;
    interventionEdits?: unknown;
    interventionTests?: unknown;
  }): Promise<{ ok: boolean; statusCode?: number; message: string }>;
  stopRun(runId: string, reason?: string): Promise<{ ok: boolean; message: string }>;
  probeLoopback(req: {
    callerRoomId: string | undefined;
    args: Record<string, unknown>;
  }): Promise<{ ok: boolean; statusCode: number; message: string }>;
  startLongTask(req: {
    runId: string;
    callerRoomId: string;
    stage: WorkflowStageId;
    command: string;
    args?: string[];
    cwd?: string;
    label?: string;
  }): Promise<{ ok: boolean; statusCode?: number; message: string; task?: unknown }>;
  listLongTasks(runId: string): Promise<{ ok: boolean; statusCode?: number; summary: string; tasks?: unknown[] }>;
  stopLongTask(req: {
    runId: string;
    callerRoomId: string;
    taskId: string;
  }): Promise<{ ok: boolean; statusCode?: number; message: string }>;
  submitReview(req: {
    roomId: string;
    payload: Record<string, unknown>;
  }): Promise<{ ok: boolean; message: string; normalized?: WorkflowReviewOutput }>;
}

export const TEDCUB_WORKFLOW_TOOL: McpToolDefinition = {
  name: "tedcub_workflow",
  description:
    "管理 Tedcub 原生 5 阶段研发工作流（调研 -> 前后端并行 worktree -> 独立审阅 ⇄ 返修 -> 提交前总审）。项目母房可启动、查询和管理工作流。开发子房可查询状态和管理本阶段长任务。只读子房可查询状态和长任务列表。启用 hostAccess 的活动审阅子房还可调用 probe_loopback 发起只读 HTTP GET。默认 workspace，可显式启用 hostAccess 或选用 host-verified。额外目录须为经校验的绝对路径。开发子房预计超过 2 分钟的构建、测试或压测可用 start_longtask。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "start",
          "status",
          "list",
          "answer_gate",
          "inspect",
          "pause_for_intervention",
          "stop",
          "start_longtask",
          "list_longtasks",
          "stop_longtask",
          "probe_loopback",
          "report_delivery",
        ],
        description: "操作类型",
      },
      runId: {
        type: "string",
        description:
          "工作流 runId（report_delivery 必填，取自授权任务包。其他动作在阶段子房调用时可默认取当前 runId）",
      },
      attemptId: { type: "string", minLength: 1, description: "report_delivery 原样回传授权任务包的 ID。仅确认主人已放弃时可省略。" },
      deliveryStatus: { type: "string", enum: ["merging", "merged", "merge_blocked", "discarded"] },
      targetBranch: { type: "string", maxLength: 255 },
      mergedCommits: { type: "array", maxItems: 16, items: { type: "string", pattern: "^[0-9a-fA-F]{4,64}$" } },
      p2Handled: {
        type: "array", maxItems: 100,
        items: {
          type: "object", required: ["findingSummary", "action"], additionalProperties: false,
          properties: {
            findingSummary: { type: "string", minLength: 1, maxLength: 1000 },
            action: { type: "string", enum: ["fixed", "deferred", "skipped"] },
            note: { type: "string", maxLength: 1000 },
          },
        },
      },
      verificationSummary: { type: "string", maxLength: 4000 },
      blockedReason: { type: "string", maxLength: 4000 },
      summary: { type: "string", maxLength: 4000 },
      url: {
        type: "string",
        description: "probe_loopback 的 HTTP 回环目标。配置了启动清单时可省略，以核验全部目标。无清单时必须传入。",
      },
      method: {
        type: "string",
        enum: ["GET"],
        description: "probe_loopback 的请求方法，默认为 GET。",
      },
      stage: {
        type: "string",
        enum: ["research", "backend", "frontend", "review", "summary"],
        description: "所属阶段（start_longtask 使用；在阶段子房调用时可省略，默认取当前阶段）",
      },
      command: {
        type: "string",
        description: "受管长任务命令（start_longtask 必填）",
      },
      args: {
        type: "array",
        items: { type: "string" },
        description: "受管长任务可选参数数组，将安全转义后拼接至 command",
      },
      cwd: {
        type: "string",
        description: "受管长任务工作目录（start_longtask 可选，必须落在本阶段工作树或工作区，或者已授权的附加目录内）",
      },
      label: {
        type: "string",
        description: "受管长任务短标签（start_longtask 可选，用于生成可读 taskId）",
      },
      taskId: {
        type: "string",
        description: "受管长任务 ID（stop_longtask 必填）",
      },
      projectRoot: { type: "string", description: "目标项目物理目录绝对路径（start 必填）" },
      task: { type: "string", description: "本次研发任务描述（start 必填）" },
      constraints: { type: "string", description: "额外约束与验收要求（start 可选）" },
      title: { type: "string", description: "工作流中文短标题，建议 10--24 字（start 可选）" },
      proposalId: { type: "string", description: "关联提案 ID（start 可选）" },
      profile: {
        type: "string",
        description: "阶段模板名：default / host-verified / local-only / magpie-only（start 可选）",
      },
      hostAccess: {
        type: "boolean",
        description: "显式启用宿主机真机验证，仅提升开发阶段权限。显式 false 可覆盖模板默认值。",
      },
      extraAllowedDirectories: {
        type: "array",
        items: { type: "string" },
        description: "附加的真实绝对目录。拒绝符号链接、系统关键目录和凭据配置目录。",
      },
      reviewLoopbackUrls: {
        type: "array",
        items: { type: "string" },
        maxItems: 8,
        description: "start 可选。启用 hostAccess 时为审阅指定最多 8 个只读 HTTP 回环目标。",
      },
      useWorktree: { type: "boolean", description: "是否默认启用独立 git worktree 隔离（默认 true）" },
      baseRef: { type: "string", description: "worktree 起点 Git 引用（默认 HEAD）" },
      maxRounds: { type: "number", description: "单批自动返修轮数（默认 5），到达后交关口审查" },
      gateMode: {
        type: "string",
        enum: ["bot-auto", "human"],
        description: "关口模式：bot-auto（默认，常规关口项目 bot 可答）或 human（仅主人拍板）",
      },
      notificationMode: {
        type: "string",
        enum: ["quiet", "verbose"],
        description: "母房通知模式：quiet（默认，常规阶段进度仅更新右侧工作流面板，仅关口/异常/最终总审通知母房）或 verbose（全量阶段进度通知母房）",
      },
      maxBotAutoHostReReviews: { type: "number", description: "项目 Bot 宿主验证复审软上限（bot-auto 默认 5）" },
      maxBotAutoHandoffRetries: { type: "number" },
      maxBotAutoLongTaskContinues: { type: "number" },
      maxBotAutoGateRounds: { type: "number", description: "项目 Bot 自主续修历史计数配置（默认 3，不触发人工升级）" },
      skillMode: {
        type: "string",
        enum: ["replace", "append"],
        description: "阶段双轨技能合并模式：replace（默认）或 append",
      },
      skills: {
        type: "object",
        description: "按阶段覆盖技能配置（{ research/backend/frontend/review/summary: string[] | { available?, required? } }）",
      },
      skipFrontend: { type: "boolean", description: "是否跳过前端阶段（默认 false）" },
      skipBackend: { type: "boolean", description: "是否跳过后端阶段（默认 false）" },
      repairParallelMode: { type: "string", enum: ["serial_on_both", "parallel"] },
      sharedContractPaths: { type: "array", items: { type: "string" } },
      botInterventionAfterRound: { type: "integer", minimum: 1 },
      maxTotalRepairRounds: { type: "integer", minimum: 1, maximum: 50, description: "累计返修与复审保险丝（默认 15）" },
      maxConsecutiveStagnantBotInterventions: { type: "integer", minimum: 1, maximum: 20, description: "连续无进展干预保险丝（默认 5）" },
      maxBotInterventions: { type: "integer", minimum: 0 },
      gateId: { type: "string", description: "当前打开的关口 ID（answer_gate 必填）" },
      choice: {
        type: "string",
        enum: [
          "summarize",
          "fix-all",
          "re-review",
          "escalate",
          "instruct-frontend",
          "instruct-backend",
          "instruct-contract",
          "stop",
          "retry",
          "continue",
          "provide-input",
        ],
        description: "关口决策动作（answer_gate 必填）。以当前关口的 allowedBotChoices 为准。summarize 需提供至少 20 字审查结论，且工作树未变；改动后须独立 re-review。保险丝 409 时按返回允许动作在同一关口修正。",
      },
      reason: { type: "string", description: "决策理由或返修指示。暂停干预需要说明原因，干预作答须提供根因与证据（stop 可选）。宿主验证 re-review 需要真实回执路径与摘要。" },
      interventionEdits: {
        type: "array", minItems: 1, maxItems: 8,
        description: "仅 bot_intervention 的 re-review 可用。与 interventionTests 一同提交，验证通过返回 202 后，用同一关口 ID 再提交一次 re-review。",
        items: {
          type: "object", required: ["role", "file", "before", "after"], additionalProperties: false,
          properties: {
            role: { type: "string", enum: ["backend", "frontend"] },
            file: { type: "string" }, before: { type: "string" }, after: { type: "string" },
          },
        },
      },
      interventionTests: {
        type: "object", additionalProperties: false,
        description: "按实际修改端提供定向 Node.js 测试文件。路径相对对应隔离工作树。",
        properties: {
          backend: { type: "array", minItems: 1, maxItems: 8, items: { type: "string" } },
          frontend: { type: "array", minItems: 1, maxItems: 8, items: { type: "string" } },
        },
      },
    },
    required: ["action"],
    allOf: [{
      if: { properties: { action: { const: "report_delivery" } } },
      then: {
        required: ["runId", "deliveryStatus"],
        if: { properties: { deliveryStatus: { const: "discarded" } } },
        else: { required: ["attemptId"] },
      },
    }],
  },
};

export const TEDCUB_WORKFLOW_SUBMIT_REVIEW_TOOL: McpToolDefinition = {
  name: "tedcub_workflow_submit_review",
  description:
    "工作流审阅阶段专用提交工具：提交结构化代码审阅结论（WorkflowReviewOutput）。在完成对前后端 worktree diff、测试与接口契约的独立审阅后必须调用此工具提交结构化 findings。",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      verdict: {
        type: "string",
        enum: ["PASS", "PASS_WITH_NOTES", "CHANGES_REQUESTED"],
        description: "审阅结论：存在任意 P0/P1 必须为 CHANGES_REQUESTED",
      },
      summary: { type: "string", description: "本轮审阅总体结论" },
      contractCheck: { type: "string", description: "接口契约一致性核对结论" },
      requiredChecks: {
        type: "array",
        items: { type: "string" },
        description: "本轮核查或要求复跑的验证命令清单",
      },
      findings: {
        type: "array",
        description: "结构化缺陷与建议清单",
        items: {
          type: "object",
          properties: {
            severity: { type: "string", enum: ["P0", "P1", "P2"] },
            owner: { type: "string", enum: ["frontend", "backend", "contract"] },
            location: { type: "string", description: "文件路径:行号或符号名" },
            problem: { type: "string", description: "具体影响、复现或代码证据" },
            suggestion: { type: "string", description: "最小修复建议与针对性复验方式" },
            category: {
              type: "string",
              enum: ["core_blocker", "regression", "edge_case_nitpick", "environment_blocker"],
              description: "每项请填写。仅剩宿主硬件、隔离权限或外部服务证据时用 environment_blocker；能由代码或契约改动解决的阻断应使用对应代码分类。",
            },
            introducedInRound: { type: "boolean", description: "每项请填写。仅有证据表明属于本轮新引入的问题才填 true，既有问题或仍缺验收证据填 false。" },
          },
          required: ["severity", "owner", "location", "problem", "suggestion"],
        },
      },
    },
    required: ["verdict", "summary", "contractCheck", "findings", "requiredChecks"],
  },
};

const VALID_STAGES = new Set<WorkflowStageId>(["research", "backend", "frontend", "review", "summary"]);
const READONLY_STAGE_ACTIONS = new Set(["status", "list_longtasks"]);
const STAGE_ROOM_ALLOWED_ACTIONS = new Set([...READONLY_STAGE_ACTIONS, "start_longtask", "stop_longtask"]);

export async function executeWorkflowTool(
  kernel: SopKernel,
  roomId: string | undefined,
  args: Record<string, unknown>,
  host: WorkflowToolHost,
): Promise<{ ok: boolean; text: string; statusCode?: number }> {
  const action = String(args.action || "").trim();
  if (action === "probe_loopback") {
    const res = await host.probeLoopback({ callerRoomId: roomId, args });
    return { ok: res.ok, statusCode: res.statusCode, text: res.ok ? res.message : `${res.statusCode} ${res.message}` };
  }
  const callerRoom = roomId ? kernel.getRoom(roomId) : null;
  const isStageSubRoom = callerRoom?.subRoomOrigin === "workflow";
  if (action === "report_delivery") {
    if (!callerRoom || callerRoom.archived || isStageSubRoom) {
      return { ok: false, statusCode: 403, text: "403 DELIVERY_FORBIDDEN 只有所属且未归档的项目母房可以上报交付。" };
    }
    const runId = typeof args.runId === "string" ? args.runId.trim() : "";
    if (!runId || runId.includes("\0")) {
      return { ok: false, statusCode: 400, text: "400 INVALID_ARGUMENT 必须提供有效的 runId。" };
    }
    const { attemptId, deliveryStatus, targetBranch, mergedCommits, p2Handled, verificationSummary, blockedReason, summary } = args;
    const res = await host.reportDelivery({
      callerRoomId: callerRoom.id, runId, attemptId, deliveryStatus, targetBranch, mergedCommits,
      p2Handled, verificationSummary, blockedReason, summary,
    });
    return { ok: res.ok, statusCode: res.statusCode,
      text: res.ok ? res.message : [res.statusCode, res.code, res.message].filter(Boolean).join(" ") };
  }
  const stageMeta = isStageSubRoom ? callerRoom?.workflowMeta : undefined;
  const projectRoomId =
    isStageSubRoom && stageMeta?.projectRoomId
      ? stageMeta.projectRoomId
      : roomId || "";

  if (isStageSubRoom) {
    if (!stageMeta?.runId) return { ok: false, text: "工作流阶段子房缺少所属 run 信息。" };
    const canManageLongTasks = (stageMeta.stage === "backend" || stageMeta.stage === "frontend") &&
      callerRoom?.authState?.preset !== "readonly";
    if (!canManageLongTasks && !READONLY_STAGE_ACTIONS.has(action)) {
      return { ok: false, text: `只读工作流阶段子房仅允许调用 status / list_longtasks（禁止执行 ${action || "(空)"}）。` };
    }
    if (!STAGE_ROOM_ALLOWED_ACTIONS.has(action)) {
      return {
        ok: false,
        text: `工作流阶段子房仅允许调用 status / start_longtask / list_longtasks / stop_longtask（禁止执行 ${action || "(空)"}）。`,
      };
    }
    const requestedRunId = String(args.runId || "").trim();
    if (requestedRunId && requestedRunId !== stageMeta.runId) {
      return {
        ok: false,
        text: `阶段子房仅允许操作所属 run（${stageMeta.runId}），拒绝跨 run 访问 ${requestedRunId}。`,
      };
    }
  }

  const effectiveRunId = String(args.runId || stageMeta?.runId || "").trim();

  if (action === "list") {
    const res = host.listRuns(projectRoomId || undefined);
    return { ok: res.ok, text: res.summary };
  }

  if (action === "status") {
    if (!effectiveRunId) return { ok: false, text: "缺少必填参数 runId。" };
    const res = host.getRunStatus(effectiveRunId);
    return { ok: res.ok, text: res.summary };
  }

  if (action === "start_longtask") {
    if (!callerRoom) return { ok: false, text: "启动受管长任务需要有效的调用房间。" };
    if (!effectiveRunId) return { ok: false, text: "start_longtask 必须提供 runId。" };
    const rawStage = String(args.stage || stageMeta?.stage || "").trim() as WorkflowStageId;
    if (!VALID_STAGES.has(rawStage)) {
      return {
        ok: false,
        text: "start_longtask 必须提供有效 stage（research / backend / frontend / review / summary）。",
      };
    }
    if (stageMeta && rawStage !== stageMeta.stage) {
      return { ok: false, text: "阶段子房仅允许在所属阶段启动长任务。" };
    }
    const command = String(args.command || "").trim();
    if (!command) {
      return { ok: false, text: "start_longtask 必须提供非空 command。" };
    }
    const cmdArgs = Array.isArray(args.args)
      ? args.args.map((a) => String(a))
      : undefined;
    const res = await host.startLongTask({
      runId: effectiveRunId,
      callerRoomId: callerRoom.id,
      stage: rawStage,
      command,
      args: cmdArgs,
      cwd: typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined,
      label: typeof args.label === "string" && args.label.trim() ? args.label.trim() : undefined,
    });
    return { ok: res.ok, text: res.message };
  }

  if (action === "list_longtasks") {
    if (!effectiveRunId) return { ok: false, text: "list_longtasks 必须提供 runId。" };
    const res = await host.listLongTasks(effectiveRunId);
    return { ok: res.ok, text: res.summary };
  }

  if (action === "stop_longtask") {
    if (!callerRoom) return { ok: false, text: "停止受管长任务需要有效的调用房间。" };
    if (!effectiveRunId) return { ok: false, text: "stop_longtask 必须提供 runId。" };
    const taskId = String(args.taskId || "").trim();
    if (!taskId) return { ok: false, text: "stop_longtask 必须提供 taskId。" };
    const res = await host.stopLongTask({ runId: effectiveRunId, taskId, callerRoomId: callerRoom.id });
    return { ok: res.ok, text: res.message };
  }

  if (action === "start") {
    if (!projectRoomId) {
      return { ok: false, text: "无法确定所属项目母房 roomId，无法启动工作流。" };
    }
    const projectRoot = String(args.projectRoot || "").trim();
    const task = String(args.task || "").trim();
    if (!projectRoot || !task) {
      return { ok: false, text: "启动工作流必须提供 projectRoot 与 task。" };
    }
    if (args.title !== undefined && typeof args.title !== "string") {
      return { ok: false, text: "title 必须是字符串。" };
    }
    const { hostAccess, extraAllowedDirectories, reviewLoopbackUrls } = args;
    if (hostAccess !== undefined && typeof hostAccess !== "boolean") {
      return { ok: false, text: "hostAccess 必须为布尔值。" };
    }
    if (extraAllowedDirectories !== undefined && (
      !Array.isArray(extraAllowedDirectories) || extraAllowedDirectories.some((value) => typeof value !== "string")
    )) {
      return { ok: false, text: "extraAllowedDirectories 必须为目录字符串数组。" };
    }
    if (reviewLoopbackUrls !== undefined && (
      !Array.isArray(reviewLoopbackUrls) || reviewLoopbackUrls.some((value) => typeof value !== "string")
    )) {
      return { ok: false, text: "reviewLoopbackUrls 必须为 URL 字符串数组。" };
    }
    const res = await host.startRun({
      repairParallelMode: args.repairParallelMode,
      sharedContractPaths: args.sharedContractPaths,
      botInterventionAfterRound: args.botInterventionAfterRound,
      maxTotalRepairRounds: args.maxTotalRepairRounds,
      maxConsecutiveStagnantBotInterventions: args.maxConsecutiveStagnantBotInterventions,
      maxBotInterventions: args.maxBotInterventions,
      projectRoomId,
      projectRoot,
      task,
      constraints: typeof args.constraints === "string" ? args.constraints : undefined,
      title: args.title,
      proposalId: typeof args.proposalId === "string" ? args.proposalId : undefined,
      profile: typeof args.profile === "string" ? args.profile : undefined,
      hostAccess,
      extraAllowedDirectories,
      reviewLoopbackUrls,
      useWorktree: typeof args.useWorktree === "boolean" ? args.useWorktree : undefined,
      baseRef: typeof args.baseRef === "string" ? args.baseRef : undefined,
      maxRounds: typeof args.maxRounds === "number" ? args.maxRounds : undefined,
      gateMode:
        args.gateMode === "human" || args.gateMode === "bot-auto" ? args.gateMode : undefined,
      notificationMode:
        args.notificationMode === "quiet" || args.notificationMode === "verbose"
          ? args.notificationMode
          : undefined,
      maxBotAutoHostReReviews:
        typeof args.maxBotAutoHostReReviews === "number" ? args.maxBotAutoHostReReviews : undefined,
      maxBotAutoHandoffRetries: typeof args.maxBotAutoHandoffRetries === "number" ? args.maxBotAutoHandoffRetries : undefined,
      maxBotAutoLongTaskContinues: typeof args.maxBotAutoLongTaskContinues === "number" ? args.maxBotAutoLongTaskContinues : undefined,
      maxBotAutoGateRounds:
        typeof args.maxBotAutoGateRounds === "number" ? args.maxBotAutoGateRounds : undefined,
      skillMode:
        args.skillMode === "replace" || args.skillMode === "append" ? args.skillMode : undefined,
      skills:
        args.skills && typeof args.skills === "object" && !Array.isArray(args.skills)
          ? (args.skills as Partial<Record<WorkflowStageId, WorkflowStageSkillsInput>>)
          : undefined,
      skipFrontend: typeof args.skipFrontend === "boolean" ? args.skipFrontend : undefined,
      skipBackend: typeof args.skipBackend === "boolean" ? args.skipBackend : undefined,
    });
    return { ok: res.ok, text: res.ok ? res.message : res.error || res.message };
  }

  if (action === "inspect" || action === "pause_for_intervention") {
    if (!callerRoom) return { ok: false, statusCode: 403, text: "仅所属项目母房可以诊断或暂停干预。" };
    if (!effectiveRunId) return { ok: false, statusCode: 400, text: "必须提供 runId。" };
    const request = { callerRoomId: callerRoom.id, runId: effectiveRunId };
    if (action === "inspect" && host.inspectRun) {
      const result = await host.inspectRun(request);
      return { ok: result.ok, statusCode: result.statusCode, text: result.ok ? JSON.stringify(result.data) : result.message };
    }
    if (action === "pause_for_intervention" && host.pauseForIntervention) {
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      if (!reason) return { ok: false, statusCode: 400, text: "暂停干预需要非空 reason。" };
      const result = await host.pauseForIntervention({ ...request, reason });
      return { ok: result.ok, statusCode: result.statusCode, text: result.ok ? JSON.stringify(result) : result.message };
    }
    return { ok: false, statusCode: 409, text: "当前宿主未启用工作流诊断。" };
  }

  if (action === "answer_gate") {
    const runId = String(args.runId || "").trim();
    const gateId = String(args.gateId || "").trim();
    const choice = String(args.choice || "").trim() as WorkflowGateChoice;
    if (!runId || !gateId || !choice) {
      return { ok: false, text: "answer_gate 必须提供 runId、gateId 与 choice。" };
    }
    if (!callerRoom) return { ok: false, statusCode: 403, text: "关口作答需要在所属项目母房发起。" };
    // Tool callers always act as the project bot.
    const res = await host.answerGate({
      callerRoomId: callerRoom.id,
      runId,
      gateId,
      choice,
      decidedBy: "project-bot",
      reason: typeof args.reason === "string" ? args.reason : undefined,
      interventionEdits: args.interventionEdits,
      interventionTests: args.interventionTests,
    });
    return { ok: res.ok, statusCode: res.statusCode, text: res.message };
  }

  if (action === "stop") {
    const runId = String(args.runId || "").trim();
    if (!runId) return { ok: false, text: "stop 必须提供 runId。" };
    const res = await host.stopRun(
      runId,
      typeof args.reason === "string" ? args.reason : undefined,
    );
    return { ok: res.ok, text: res.message };
  }

  return { ok: false, text: `不支持的 tedcub_workflow action：${action || "(空)"}` };
}

export async function executeWorkflowSubmitReviewTool(
  roomId: string | undefined,
  args: Record<string, unknown>,
  host: WorkflowToolHost,
): Promise<{ ok: boolean; text: string }> {
  if (!roomId) {
    return { ok: false, text: "缺少当前审阅子房 roomId，无法提交结构化审阅。" };
  }
  const res = await host.submitReview({ roomId, payload: args });
  return { ok: res.ok, text: res.message };
}
