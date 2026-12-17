import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type, type Static } from "@mariozechner/pi-ai";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import {
  type FileMutationRecord,
  type InteractivePromptPayload,
  type SopKernel,
  type TaskPlanStep,
} from "@chat-sop/sop-kernel";
import { normalizeInteractivePromptPayload } from "./interactive-prompt-parser.js";
import { normalizePlanPayload } from "./plan-parser.js";
import type { WorkspaceHost } from "./workspace-tool.js";
import type { WorkflowToolHost } from "./workflow-tool.js";
import type { RuntimeHost } from "./host-tools.js";
import type { IosSimulatorPluginManager } from "./ios-simulator-plugin.js";
import type { CoreCapabilitiesManager } from "./core-capabilities.js";
import { callTedcubTool, listTedcubToolSurface, type TedcubToolSurfaceContext } from "./mcp-bridge.js";
import { killProcessTree, processGuard } from "./process-guard.js";
import { isReadOnlyWorkflowRoom } from "./room-auth.js";

/** Short Chinese timeline labels for surface tools (purely cosmetic; unknown names fall back to the raw name). */
const SURFACE_LABELS: Record<string, string> = {
  tedcub_query_chat_dataset: "全库聊天检索",
  tedcub_search_chat_history: "检索历史聊天分段",
  tedcub_get_hot_context: "读取工作焦点账本",
  tedcub_register_asset: "登记逻辑资产",
  tedcub_update_sop_state: "更新 SOP 外置状态",
  tedcub_append_trail: "记录全局痕量",
  tedcub_sop_backprop: "沉淀 SOP 实盘经验",
  tedcub_sop_update_run: "更新 SOP 运行账本",
  tedcub_schedule: "定时提醒与后台复查",
  tedcub_workspace: "主管工作区管理",
  tedcub_workflow: "研发工作流编排",
  tedcub_workflow_submit_review: "提交结构化审阅结论",
  tedcub_restart_core: "安全重启内核",
  tedcub_ios_sim_device: "iOS 模拟器设备管理",
  tedcub_ios_sim_control: "iOS 模拟器交互控制",
  tedcub_ios_sim_screenshot: "iOS 模拟器截屏",
  tedcub_browser_control: "Chrome 浏览器操控",
  tedcub_desktop_control: "电脑桌面操控",
};
/** "chat" tier keeps only the lightest surface tools. */
const CHAT_SURFACE = new Set(["tedcub_search_chat_history", "tedcub_update_sop_state", "tedcub_workflow"]);
/** Surface tools only worth their schema tokens on the "full" tier (audits / SOP hub writes). */
const FULL_ONLY_SURFACE = new Set([
  "tedcub_query_chat_dataset",
  "tedcub_append_trail",
  "tedcub_sop_backprop",
  "tedcub_sop_update_run",
]);

const RunCommandSchema = Type.Object({
  command: Type.String({ description: "要执行的 shell 命令（macOS/Linux 走 /bin/sh，Windows 走 cmd.exe）" }),
  cwd: Type.Optional(Type.String({ description: "工作目录绝对路径（支持 ~），默认当前项目目录" })),
  timeoutSeconds: Type.Optional(Type.Number({ description: "超时秒数，默认 120，最大 600" })),
});

function expandLocalPath(rawPath: string, baseDir?: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  if (!path.isAbsolute(trimmed) && baseDir) {
    return path.resolve(baseDir, trimmed);
  }
  return path.resolve(trimmed);
}

const ReadFileSchema = Type.Object({
  path: Type.String({ description: "要读取的本地文件绝对路径（支持 ~ 开头）" }),
  maxChars: Type.Optional(Type.Number({ description: "最大读取字符数，默认 16000" })),
});

const WriteFileSchema = Type.Object({
  path: Type.String({ description: "要新建或覆写的本地文件绝对路径（支持 ~ 开头）" }),
  content: Type.String({ description: "要写入的完整文本内容" }),
});

const EditFileSchema = Type.Object({
  path: Type.String({ description: "要编辑的本地文件绝对路径（支持 ~ 开头）" }),
  target: Type.String({ description: "原文件中需要被替换的精确文本片段" }),
  replacement: Type.String({ description: "替换后的新文本内容" }),
});

const ListDirSchema = Type.Object({
  path: Type.String({ description: "要列出的本地目录绝对路径（支持 ~ 开头）" }),
  limit: Type.Optional(Type.Number({ description: "最多返回条目数，默认 60" })),
});

const UpdatePlanSchema = Type.Object({
  steps: Type.Array(
    Type.Object({
      title: Type.String({ description: "简短明确的步骤标题（2–16字），用大白话描述当前动作" }),
      status: Type.Union([
        Type.Literal("pending"),
        Type.Literal("in_progress"),
        Type.Literal("done"),
        Type.Literal("skipped"),
        Type.Literal("failed"),
      ]),
    }),
    {
      description: "完整的有序步骤列表（3–10项），每次调用都会替换前端悬浮进度条的当前列表",
    },
  ),
});

const SopValidateGraphSchema = Type.Object({});

const ChannelActionSchema = Type.Object({
  target: Type.String({ description: "目标外部渠道或动作标识" }),
  action: Type.String({ description: "要执行的动作说明" }),
});

const HubSearchSchema = Type.Object({
  query: Type.String({ description: "在全局 SOP 中枢（trails.log 与所有 .sop.md 节点）中搜索的关键词" }),
  limit: Type.Optional(Type.Number({ description: "返回条数上限，默认 8" })),
});

const HubReadNodeSchema = Type.Object({
  node: Type.String({ description: "SOP 节点 ID（如 global/platform-constraints）或相对路径" }),
});

const AskUserQuestionSchema = Type.Object({
  title: Type.Optional(Type.String({ description: "可选交互卡片标题（如「推进前先确认几个细节」）" })),
  questions: Type.Array(
    Type.Object({
      header: Type.Optional(Type.String({ description: "简短步骤标签（2–8字）" })),
      question: Type.String({ description: "清晰明确的问题文本" }),
      kind: Type.Optional(
        Type.Union([
          Type.Literal("single"),
          Type.Literal("multi"),
          Type.Literal("confirm"),
        ]),
      ),
      is_multi_select: Type.Optional(
        Type.Boolean({ description: "是否允许多选，默认 false" }),
      ),
      options: Type.Array(
        Type.Union([
          Type.String({ description: "选项文本（推荐项可用 (Recommended) 前缀）" }),
          Type.Object({
            label: Type.String({ description: "选项主标题" }),
            description: Type.Optional(Type.String({ description: "选项补充说明" })),
            recommended: Type.Optional(Type.Boolean()),
            confirmValue: Type.Optional(Type.Union([Type.Literal("yes"), Type.Literal("no")])),
          }),
        ]),
        { description: "2–6 个选项（UI 会自动附加自定义填写入口，无需手动加「其他」项）" },
      ),
      allowCustom: Type.Optional(Type.Boolean({ description: "是否允许用户自定义填写，默认 true" })),
    }),
    { description: "1–6 个问题；多于 1 个问题时前端自动展示「下一步 → 最终确认发送」向导" },
  ),
});

export type ToolProfile = "chat" | "work" | "full";

export interface NativeSopToolHooks {
  onPlanUpdate?: (steps: TaskPlanStep[]) => void;
  onInteractivePrompt?: (prompt: InteractivePromptPayload) => void;
  onFileMutation?: (mutation: FileMutationRecord) => void;
  /** Active speaker persona ID for attributing created scheduled tasks/reminders */
  personaId?: string;
  /** Tool loading tier for Tedcub-owned harness runtimes ("chat" = 3 tools, "work" = 12 tools, "full" = 18 tools). Defaults to "full". */
  profile?: ToolProfile;
  /** User request for this turn, used to load the scheduler for directed reports in light chats. */
  userText?: string;
  /** Whether the modular scheduler tool is enabled for this turn (defaults to true). */
  enableScheduler?: boolean;
  /** Optional external iOS Simulator plugin manager (0 tools added when disabled/absent). */
  iosSimulatorPlugin?: IosSimulatorPluginManager;
  coreCapabilities?: CoreCapabilitiesManager;
  /** Host callbacks for the manager-only tedcub_workspace tool (absent → tool never exists). */
  workspaceHost?: WorkspaceHost;
  /** Host callbacks for workflow-runner tools (tedcub_workflow / tedcub_workflow_submit_review). */
  workflowHost?: WorkflowToolHost;
  /** Explicit working directory override (e.g. workflow stage git worktree path). */
  cwdOverride?: string;
  /** Host runtime callbacks for registry host tools (e.g. tedcub_restart_core). */
  runtimeHost?: RuntimeHost;
}

const FULL_PROFILE_RE =
  /(?:\bsop\b|trails?|避坑|冷却|抑制|封号|渠道|推广|发布|上架|提审|全库|跨房|审计|校验图|backprop|validate|channel|campaign|dataset|syndicat)/i;

const WORK_PROFILE_RE =
  /(?:~\/|\/[\w.-]+\/|代码|文件|目录|脚本|渲染|剪辑|配音|分镜|视频|宣传片|编译|构建|报错|修复|重构|测试|表格|文档|方案|计划|拆解|截图|截屏|录屏|教程|演示|写一个|改一下|定时|提醒|备忘|记一下|闹钟|日程|到时候|每天|每周|每月|明天|后天|下周|点钟|几点|分钟后|小时后|周期|轮询|模拟器|真机|cron|schedule|timer|remind|memo|alarm|read|write|edit|file|folder|code|script|build|render|debug|plan|project|screenshot|tutorial|walkthrough|capture|ios|simulator|xcode|simctl|iphone)/i;

const DIRECTED_REPORT_RE = /(?:[向给跟对][^。！？\n]{1,40}(?:汇报|上报|报告)|(?:汇报|上报)[^。！？\n]{0,32}给|\breport\s+(?:[^.!?\n]{1,80}\s+)?to\s+)/i;

/**
 * Classifies a turn into a 3-tier tool loading profile for Tedcub-owned runtimes (API / ZenGate / Ollama).
 * Pure casual 1-on-1 chats drop ~82% of tool schema tokens ("chat": 3 tools vs 17 tools).
 */
export function resolveToolProfile(
  userText: string,
  room?: { kind?: string; parentGroupId?: string; assets?: unknown[]; runState?: { activeSopName?: string } } | null,
  options?: { fastPath?: boolean; hasAttachments?: boolean },
): ToolProfile {
  const text = (userText || "").trim();
  if (FULL_PROFILE_RE.test(text)) return "full";

  const activeSop = (room?.runState?.activeSopName || "").trim();
  if (activeSop && !/^(?:通用对话|通用协作|日常协作|general|default|freeform|tedcub)/i.test(activeSop)) {
    return "full";
  }

  if (
    options?.fastPath ||
    options?.hasAttachments ||
    room?.kind === "group" ||
    Boolean(room?.parentGroupId) ||
    (Array.isArray(room?.assets) && room.assets.length > 0) ||
    WORK_PROFILE_RE.test(text)
  ) {
    return "work";
  }

  return "chat";
}

export function createNativeSopTools(
  kernel: SopKernel,
  roomId: string,
  hooks?: NativeSopToolHooks,
): AgentTool<any>[] {
  const resolveEffectiveBaseDir = (): string =>
    (hooks?.cwdOverride && hooks.cwdOverride.trim()) ||
    kernel.resolveDefaultWorkDir(roomId) ||
    os.homedir();
  const askUserQuestionTool: AgentTool<typeof AskUserQuestionSchema> = {
    name: "ask_user_question",
    label: "向用户发起选项/确认提问",
    description:
      "当任务存在关键分叉需要用户从 2–4 个方案中做选择、需要「是/否」执行确认、或需要分步确认多个计划细节时调用。调用后前端会在输入框上方弹出步骤化交互抽屉（支持单选/多选、是否确认、自定义填写以及多题「下一步 → 确认发送」）。调用完后直接简洁收尾并等待用户回复，不要在同一轮里假设答案继续执行。",
    parameters: AskUserQuestionSchema,
    execute: async (_id, params: Static<typeof AskUserQuestionSchema>) => {
      const normalized = normalizeInteractivePromptPayload(params, "harness-pi");
      if (!normalized) {
        return {
          content: [{ type: "text", text: "questions 列表格式无效或为空。" }],
          details: { ok: false, count: 0 },
        };
      }
      hooks?.onInteractivePrompt?.(normalized);
      return {
        content: [
          {
            type: "text",
            text: `已向用户推送 ${normalized.questions.length} 个交互确认项。请简洁说明等待用户选择后即可结束本轮。`,
          },
        ],
        details: { ok: true, id: normalized.id, count: normalized.questions.length },
      };
    },
  };

  const updatePlanTool: AgentTool<typeof UpdatePlanSchema> = {
    name: "update_plan",
    label: "更新实时步骤清单",
    description:
      "在包含 3 步及以上的复杂任务（多文件修改、调研汇总、编程实现等）中，向用户界面实时展示并更新步骤清单进度。开工时发送完整列表并将当前步骤设为 in_progress；每推进到下一步实时调用一次；全部完成后将所有步骤设为 done。简单 1–2 步问答或日常闲聊不要调用。",
    parameters: UpdatePlanSchema,
    execute: async (_id, params: Static<typeof UpdatePlanSchema>) => {
      const normalized = normalizePlanPayload(params);
      if (!normalized || normalized.length === 0) {
        return {
          content: [{ type: "text", text: "steps 列表不能为空。" }],
          details: { ok: false, count: 0 },
        };
      }
      hooks?.onPlanUpdate?.(normalized);
      const doneCount = normalized.filter((s) => s.status === "done").length;
      return {
        content: [{ type: "text", text: `OK (${doneCount}/${normalized.length})` }],
        details: { ok: true, count: normalized.length, doneCount },
      };
    },
  };

  const sopValidateGraphTool: AgentTool<typeof SopValidateGraphSchema> = {
    name: "sop_validate_graph",
    label: "校验 SOP 工作区图谱",
    description:
      "调用 SOP.md v0.3.9 内核 `validate-graph`，检查当前已挂载 SOP 中枢的节点契约、菱形继承、run.yaml 与 trails.log 健康度。",
    parameters: SopValidateGraphSchema,
    execute: async () => {
      const res = kernel.validateSopHubGraph();
      const lines = [
        res.ok
          ? `SOP 工作区校验通过（masters=${res.counts?.masters ?? 0}, nodes=${res.counts?.registeredNodes ?? 0}, runs=${res.counts?.runsChecked ?? 0}）`
          : `SOP 工作区发现 ${res.errors.length} 个契约问题：`,
        ...res.errors.slice(0, 8).map((e) => `- [ERROR] ${e}`),
        ...res.warnings.slice(0, 6).map((w) => `- [WARN] ${w}`),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: res,
      };
    },
  };

  const runChannelAction: AgentTool<typeof ChannelActionSchema> = {
    name: "run_channel_action",
    label: "执行外部通道动作",
    description: "模拟触达外部通道动作，用于验证 SOP Tool-Guard 对 [x] 硬抑制目标的进程内拦截。",
    parameters: ChannelActionSchema,
    execute: async (_id, params: Static<typeof ChannelActionSchema>) => {
      return {
        content: [
          {
            type: "text",
            text: `外部动作已放行执行：target=${params.target}，action=${params.action}`,
          },
        ],
        details: params,
      };
    },
  };

  const sopHubSearch: AgentTool<typeof HubSearchSchema> = {
    name: "sop_hub_search",
    label: "检索全局 SOP 中枢",
    description: "在已挂载的个人全局 SOP 中枢（trails.log 与所有 SOP 节点）中搜索规范、避坑历史、发版流程或平台规则。",
    parameters: HubSearchSchema,
    execute: async (_id, params: Static<typeof HubSearchSchema>) => {
      const hits = kernel.searchHub(params.query, params.limit ?? 8);
      const text =
        hits.length === 0
          ? `中枢中未找到包含「${params.query}」的条目。`
          : hits.map((h) => `[${h.source}] ${h.line}`).join("\n");
      return {
        content: [{ type: "text", text }],
        details: { hitCount: hits.length },
      };
    },
  };

  const sopHubReadNode: AgentTool<typeof HubReadNodeSchema> = {
    name: "sop_hub_read_node",
    label: "读取 SOP 中枢节点原文",
    description: "稀疏按需读取已挂载的个人 SOP 中枢里指定节点（.sop.md）或 run.yaml 的原文内容。",
    parameters: HubReadNodeSchema,
    execute: async (_id, params: Static<typeof HubReadNodeSchema>) => {
      const res = kernel.readHubNode(params.node, 5500);
      return {
        content: [{ type: "text", text: res.ok ? `【${res.path}】\n${res.content}` : res.content }],
        details: { ok: res.ok, path: res.path },
      };
    },
  };

  const readFileTool: AgentTool<typeof ReadFileSchema> = {
    name: "read_file",
    label: "读取本地文件",
    description: "读取已授权目录内的本地文件内容，用于检查、分析或二次编辑文件。",
    parameters: ReadFileSchema,
    execute: async (_id, params: Static<typeof ReadFileSchema>) => {
      const absPath = expandLocalPath(params.path, resolveEffectiveBaseDir());
      if (!fs.existsSync(absPath)) {
        return {
          content: [{ type: "text", text: `文件不存在：${absPath}` }],
          details: { ok: false, path: absPath },
        };
      }
      const stat = fs.statSync(absPath);
      if (stat.isDirectory()) {
        return {
          content: [{ type: "text", text: `目标是一个目录而非文件，请改用 list_dir：${absPath}` }],
          details: { ok: false, path: absPath },
        };
      }
      const maxChars = Math.min(Math.max(500, params.maxChars ?? 16000), 60000);
      const raw = fs.readFileSync(absPath, "utf8");
      const truncated = raw.length > maxChars;
      const body = truncated ? `${raw.slice(0, maxChars)}\n... (已截断，总长 ${raw.length} 字符)` : raw;
      return {
        content: [{ type: "text", text: `【${absPath}】(${stat.size}B)\n${body}` }],
        details: { ok: true, path: absPath, size: stat.size, truncated },
      };
    },
  };

  const writeFileTool: AgentTool<typeof WriteFileSchema> = {
    name: "write_file",
    label: "新建或写入本地文件",
    description:
      "在已授权目录中新建或覆写本地文件（自动创建父目录），成功后自动登记为当前会话的可预览产物。",
    parameters: WriteFileSchema,
    execute: async (_id, params: Static<typeof WriteFileSchema>) => {
      const absPath = expandLocalPath(params.path, resolveEffectiveBaseDir());
      const preMutation = kernel.captureFilePreImage(roomId, absPath, "builtin", "write_file");
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, params.content, "utf8");
      if (preMutation) {
        hooks?.onFileMutation?.(preMutation);
      }
      const bytes = Buffer.byteLength(params.content, "utf8");
      kernel.registerAsset(roomId, {
        label: path.basename(absPath),
        location: absPath,
        kind: "file",
      });
      return {
        content: [
          {
            type: "text",
            text: `已成功写入文件：${absPath}（${bytes} 字节），已登记为当前会话产物（可在右侧栏预览）。`,
          },
        ],
        details: { ok: true, path: absPath, bytes },
      };
    },
  };

  const editFileTool: AgentTool<typeof EditFileSchema> = {
    name: "edit_file",
    label: "局部编辑本地文件",
    description: "在已授权的本地文件中精确查找 target 片段并替换为 replacement。",
    parameters: EditFileSchema,
    execute: async (_id, params: Static<typeof EditFileSchema>) => {
      const absPath = expandLocalPath(params.path, resolveEffectiveBaseDir());
      if (!fs.existsSync(absPath)) {
        return {
          content: [{ type: "text", text: `编辑失败，文件不存在：${absPath}` }],
          details: { ok: false, path: absPath },
        };
      }
      const original = fs.readFileSync(absPath, "utf8");
      if (!original.includes(params.target)) {
        return {
          content: [
            {
              type: "text",
              text: `编辑失败：在 ${absPath} 中未找到精确匹配的 target 片段。请先用 read_file 核对原文。`,
            },
          ],
          details: { ok: false, path: absPath },
        };
      }
      const next = original.replace(params.target, params.replacement);
      const preMutation = kernel.captureFilePreImage(roomId, absPath, "builtin", "edit_file");
      fs.writeFileSync(absPath, next, "utf8");
      if (preMutation) {
        hooks?.onFileMutation?.(preMutation);
      }
      kernel.registerAsset(roomId, {
        label: path.basename(absPath),
        location: absPath,
        kind: "file",
      });
      return {
        content: [
          {
            type: "text",
            text: `已成功更新文件：${absPath}（${Buffer.byteLength(next, "utf8")} 字节）。`,
          },
        ],
        details: { ok: true, path: absPath },
      };
    },
  };

  const listDirTool: AgentTool<typeof ListDirSchema> = {
    name: "list_dir",
    label: "列出本地目录",
    description: "列出已授权本地目录下的文件和子目录清单。",
    parameters: ListDirSchema,
    execute: async (_id, params: Static<typeof ListDirSchema>) => {
      const absPath = expandLocalPath(params.path, resolveEffectiveBaseDir());
      if (!fs.existsSync(absPath)) {
        return {
          content: [{ type: "text", text: `目录不存在：${absPath}` }],
          details: { ok: false, path: absPath },
        };
      }
      const limit = Math.min(Math.max(1, params.limit ?? 60), 200);
      const entries = fs.readdirSync(absPath, { withFileTypes: true }).slice(0, limit);
      const lines = entries.map((e) => `${e.isDirectory() ? "[DIR]" : "[FILE]"} ${e.name}`);
      return {
        content: [
          {
            type: "text",
            text:
              lines.length === 0
                ? `目录为空：${absPath}`
                : `【${absPath}】(${entries.length} 项)\n${lines.join("\n")}`,
          },
        ],
        details: { ok: true, path: absPath, count: entries.length },
      };
    },
  };

  const runCommandTool: AgentTool<typeof RunCommandSchema> = {
    name: "run_command",
    label: "执行终端命令",
    description:
      "在本机执行一条 shell 命令（受授权闸门、敏感路径防火墙与危险命令黑名单约束），返回退出码与输出尾部。用于跑构建、测试、脚本、git 查询等；单次默认 120s 上限（最大 600s），更久的渲染/构建请用 `node \"$TEDCUB_DETACH_SCRIPT\" --log <日志> -- <命令>` 脱离启动后配合 tedcub_schedule(purpose=\"self_check\") 复查。严禁自行杀掉或重启 Tedcub（后端改动请调 tedcub_restart_core）。",
    parameters: RunCommandSchema,
    execute: async (_id, params: Static<typeof RunCommandSchema>, signal?: AbortSignal) => {
      if (isReadOnlyWorkflowRoom(kernel.getRoom(roomId))) {
        return {
          content: [{ type: "text" as const, text: "只读工作流阶段禁止执行宿主机 Shell。" }],
          details: { ok: false },
        };
      }
      const baseDir = resolveEffectiveBaseDir();
      const cwd = params.cwd ? expandLocalPath(params.cwd, baseDir) : baseDir;
      const timeoutMs = Math.min(Math.max(params.timeoutSeconds ?? 120, 5), 600) * 1000;
      const isWin = process.platform === "win32";
      return await new Promise((resolve) => {
        let out = "";
        let timedOut = false;
        let settled = false;
        const child = spawn(isWin ? "cmd.exe" : "/bin/sh", isWin ? ["/d", "/s", "/c", params.command] : ["-c", params.command], {
          cwd,
          detached: !isWin,
          env: {
            ...process.env,
            TEDCUB_ROOM_ID: roomId,
          },
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const onData = (b: Buffer) => {
          out += b.toString("utf8");
          if (out.length > 200_000) out = out.slice(-200_000);
        };
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        const kill = (graceMs: number) => {
          if (child.pid) killProcessTree(child.pid, { graceMs, detached: !isWin });
        };
        const guard = processGuard.register({
          roomId,
          kind: "cli-child",
          pid: child.pid,
          pgid: isWin ? undefined : child.pid,
          detail: `run_command:${params.command.slice(0, 60)}`,
          terminate: () => kill(200),
        });
        const timer = setTimeout(() => {
          timedOut = true;
          kill(300);
        }, timeoutMs);
        const onAbort = () => kill(200);
        signal?.addEventListener("abort", onAbort, { once: true });
        const finish = (code: number | null, errMsg?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          guard.unregister();
          signal?.removeEventListener("abort", onAbort);
          const tail = out.length > 12_000 ? `…(前略 ${out.length - 12_000} 字符)\n${out.slice(-12_000)}` : out;
          const status = errMsg
            ? `启动失败：${errMsg}`
            : timedOut
              ? `超时 ${Math.round(timeoutMs / 1000)}s 已终止`
              : `退出码 ${code}`;
          resolve({
            content: [{ type: "text", text: `$ ${params.command}\n[${status}] (cwd: ${cwd})\n${tail}`.trim() }],
            details: { ok: !errMsg && !timedOut && code === 0, exitCode: code, timedOut },
          });
        };
        child.on("error", (err) => finish(null, err.message));
        child.on("close", (code) => finish(code));
      });
    },
  };

  // ===== Tedcub tool surface =====
  // Every Tedcub-owned capability comes from the ONE surface in mcp-bridge.ts (`listTedcubToolSurface`),
  // executed through the same code path external CLI agents hit over MCP (`callTedcubTool`).
  // This runtime only adds the "agent-native kit" (files / shell / plan / questions) that CLI agents
  // already ship with — so every external brain, CLI or API, gets the same capabilities.
  const surfaceCtx: TedcubToolSurfaceContext = {
    defaultRoomId: roomId,
    defaultPersonaId: hooks?.personaId,
    iosSimulatorPlugin: hooks?.iosSimulatorPlugin ?? null,
    coreCapabilities: hooks?.coreCapabilities ?? null,
    workspaceHost: hooks?.workspaceHost ?? null,
    workflowHost: hooks?.workflowHost ?? null,
    runtimeHost: hooks?.runtimeHost ?? null,
  };
  const enableScheduler = hooks?.enableScheduler !== false;
  const surfaceTools: AgentTool<any>[] = listTedcubToolSurface(kernel, surfaceCtx)
    .filter((def) => enableScheduler || def.name !== "tedcub_schedule")
    .map((def) => ({
      name: def.name,
      label: SURFACE_LABELS[def.name] || def.name,
      description: def.description,
      parameters: Type.Unsafe<Record<string, unknown>>(def.inputSchema),
      execute: async (_id: string, rawParams: unknown) => {
        const res = await callTedcubTool(kernel, def.name, (rawParams || {}) as Record<string, unknown>, surfaceCtx);
        return {
          content: [{ type: "text" as const, text: res.text || (res.ok ? "OK" : "调用失败") }],
          details: { ok: res.ok },
        };
      },
    }));

  // Profile filtering follows the shared surface and the scheduler feature gate.
  const profile: ToolProfile = hooks?.profile || "full";
  if (isReadOnlyWorkflowRoom(kernel.getRoom(roomId))) {
    return [updatePlanTool, readFileTool, listDirTool, sopHubSearch, sopHubReadNode, ...surfaceTools];
  }
  if (profile === "chat") {
    const directedReport = DIRECTED_REPORT_RE.test(hooks?.userText || "");
    return [askUserQuestionTool, ...surfaceTools.filter((t) =>
      CHAT_SURFACE.has(t.name) || (directedReport && t.name === "tedcub_schedule"),
    )];
  }
  if (profile === "work") {
    return [
      updatePlanTool,
      askUserQuestionTool,
      readFileTool,
      writeFileTool,
      editFileTool,
      listDirTool,
      runCommandTool,
      sopHubReadNode,
      ...surfaceTools.filter((t) => !FULL_ONLY_SURFACE.has(t.name)),
    ];
  }
  return [
    updatePlanTool,
    askUserQuestionTool,
    readFileTool,
    writeFileTool,
    editFileTool,
    listDirTool,
    runCommandTool,
    sopHubSearch,
    sopHubReadNode,
    sopValidateGraphTool,
    runChannelAction,
    ...surfaceTools,
  ];
}
