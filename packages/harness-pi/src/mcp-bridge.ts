import { createHmac, timingSafeEqual } from "node:crypto";
import { isReadOnlyWorkflowRoom } from "./room-auth.js";
import {
  executeWorkflowSubmitReviewTool,
  executeWorkflowTool,
  TEDCUB_WORKFLOW_SUBMIT_REVIEW_TOOL,
  TEDCUB_WORKFLOW_TOOL,
  type WorkflowToolHost,
} from "./workflow-tool.js";
import {
  executeWorkspaceTool,
  TEDCUB_WORKSPACE_TOOL,
  type WorkspaceHost,
  type WorkspaceToolParams,
} from "./workspace-tool.js";
import {
  canRead,
  canWake,
  READ_DENIED_HINT,
  tierOf,
} from "./room-access.js";
import path from "node:path";
import { executeHostTool, listHostTools, type HostToolContext, type RuntimeHost } from "./host-tools.js";
import { buildRecentChatsSummary, type SopKernel, type TrailSign } from "@chat-sop/sop-kernel";
import { executeTedcubScheduleTool, type TedcubScheduleParams } from "./schedule-tool.js";
import type {
  IosSimControlToolParams,
  IosSimDeviceToolParams,
  IosSimScreenshotToolParams,
  IosSimulatorPluginManager,
} from "./ios-simulator-plugin.js";
import {
  CORE_CAPABILITY_MCP_TOOLS,
  type CoreCapabilitiesManager,
} from "./core-capabilities.js";

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpHttpResult {
  status: number;
  body: Record<string, unknown> | null;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

const SUPPORTED_PROTOCOL_VERSION = "2025-03-26";

export const TEDCUB_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "tedcub_query_chat_dataset",
    description:
      "Search Tedcub's local SQLite chat archive (chat.db) by keyword (employees see only their own room plus rooms the boss authorised by @-mentioning them; managers see all), roomId, or ISO time window (~8ms). Use this instead of scanning disk or external host histories when recalling prior conversations.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword to search across all rooms and partners" },
        roomId: { type: "string", description: "Optional specific room ID to filter" },
        since: { type: "string", description: "Optional ISO start timestamp" },
        until: { type: "string", description: "Optional ISO end timestamp" },
        limit: { type: "number", description: "Max records to return (default 12, max 30)" },
      },
    },
  },
  {
    name: "tedcub_search_chat_history",
    description:
      "Search verbatim historical messages inside a specific Tedcub room across all archived segments.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keyword" },
        roomId: { type: "string", description: "Optional room ID (defaults to active room header)" },
        limit: { type: "number", description: "Max hits (default 8)" },
      },
      required: ["query"],
    },
  },
  {
    name: "tedcub_get_hot_context",
    description:
      "Read the shared cross-client working-focus ledger (hot-context.yaml: active project roots, reusable scripts, recent decisions), expanded SOP hub mounts, AND recentChats (top recent visible rooms sorted strictly by updatedAt with roomId, name, topic, and lastPreview (directory only; reading another room's raw chat requires the boss to @-mention that partner first)).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "tedcub_register_asset",
    description:
      "Register an important discovered file, project folder, script, or URL into the current room's assets AND global hot-context.yaml so future chats can jump straight to it.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Short human-readable label" },
        location: { type: "string", description: "Absolute file/folder path or URL" },
        kind: {
          type: "string",
          enum: ["file", "folder", "url", "note"],
          description: "Asset kind (default file)",
        },
        pin: { type: "boolean", description: "Optionally pin the project root in hot-context.yaml" },
        roomId: { type: "string", description: "Optional room ID (defaults to active room header)" },
      },
      required: ["label", "location"],
    },
  },
  {
    name: "tedcub_update_sop_state",
    description:
      "Update the current room's external SOP state (goal, currentStep, lastDecision, status) and mirror confirmed decisions into shared hot-context.yaml.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Current room goal" },
        currentStep: { type: "string", description: "Current step title" },
        lastDecision: { type: "string", description: "Confirmed decision to preserve across sessions" },
        status: {
          type: "string",
          enum: ["idle", "running", "waiting_approval", "done"],
        },
        roomId: { type: "string", description: "Optional room ID (defaults to active room header)" },
      },
    },
  },
  {
    name: "tedcub_append_trail",
    description:
      "Append a stigmergic trail (+ / - / x / ~ / !) to the connected SOP hub trails.log (defaults to targetHub=true when hub is connected) so hard blocks [x], cooldowns [~], and preconditions [!] protect all future sessions.",
    inputSchema: {
      type: "object",
      properties: {
        sign: {
          type: "string",
          enum: ["+", "-", "x", "~", "!"],
          description: "+ positive, - friction, x hard-inhibit, ~ cooldown, ! precondition gate",
        },
        target: { type: "string", description: "Target slug (e.g. hn-show, reddit-r-macapps, zed-ext)" },
        note: { type: "string", description: "Concise verified reason / observation" },
        until: { type: "string", description: "Optional strict YYYY-MM-DD expiry for ~ cooldown" },
        req: {
          type: "array",
          items: { type: "string" },
          description: "Optional precondition keys for ! gate",
        },
        targetHub: {
          type: "boolean",
          description: "Write to connected SOP hub trails.log (default true when hub connected)",
        },
      },
      required: ["sign", "target", "note"],
    },
  },
  {
    name: "tedcub_sop_backprop",
    description:
      "Atomically persist a verified operational lesson ([verified: YYYY-MM]) into a registered SOP unit's Field Notes via SOP.md core backprop.",
    inputSchema: {
      type: "object",
      properties: {
        unitRef: { type: "string", description: "Registered SOP unit ref (e.g. global/platform-constraints)" },
        title: { type: "string", description: "Short title for the Field Note" },
        note: { type: "string", description: "Actionable verified operational lesson" },
      },
      required: ["unitRef", "title", "note"],
    },
  },
  {
    name: "tedcub_sop_update_run",
    description:
      "Create or atomically update a standard SOP.md runs/<run_id>/run.yaml state file in the connected SOP hub (or local workspace) for multi-step workflow tracking across clients.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["init", "update"],
          description: "init to create a new run.yaml, update to advance stage/status/artifacts",
        },
        runId: { type: "string", description: "Run identifier (e.g. tedcub-v1-release)" },
        masterId: { type: "string", description: "Master SOP id (required for init)" },
        stage: { type: "string", description: "Current workflow stage name" },
        status: {
          type: "string",
          enum: ["running", "blocked", "awaiting_signoff", "staged_for_signoff", "completed", "abandoned"],
          description: "SPEC-compliant run lifecycle status",
        },
        unit: { type: "string", description: "Optional unit id inside units: to update" },
        unitStatus: {
          type: "string",
          enum: ["pending", "running", "completed", "blocked", "awaiting_signoff", "staged_for_signoff", "skipped"],
          description: "Optional new status for `unit`",
        },
        note: { type: "string", description: "Optional concise progress/decision note" },
        artifact: { type: "string", description: "Optional `key=value` or file path/URL artifact to attach" },
        blocker: { type: "string", description: "Optional blocker description to append" },
        clearBlockers: { type: "boolean", description: "Set true to reset blockers to []" },
        archive: { type: "boolean", description: "Set true to move completed run into runs/archive/" },
      },
      required: ["runId"],
    },
  },
  {
    name: "tedcub_schedule",
    description:
      "On-demand persistent local scheduler (survives restarts). Supports two purposes: (1) user-requested reminders/schedules (`purpose=\"user_task\"`, with `mode=\"notify\"` for 0-token alerts or `mode=\"execute\"` to run work); (2) AI autonomous background-job check-ins (`purpose=\"self_check\"`, `mode=\"execute\"`, `kind=\"once\"`) when launching >2 min detached scripts/renders/builds (start them with `node \\\"$TEDCUB_DETACH_SCRIPT\\\" --log <file> -- <cmd>`, never plain nohup) so the current turn exits cleanly without timing out and wakes up at an adaptive ETA to inspect PID/log.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "list", "pause", "resume", "update", "delete"],
          description: "Operation to perform (default: list)",
        },
        taskId: { type: "string", description: "Target task id (required for pause/resume/update/delete)" },
        title: { type: "string", description: "Short human-readable title" },
        mode: {
          type: "string",
          enum: ["notify", "execute"],
          description:
            "notify = lightweight reminder/memo notification only (no AI wake-up, 0 token cost); execute = wake up the assigned AI partner to execute/check the task",
        },
        purpose: {
          type: "string",
          enum: ["user_task", "self_check"],
          description:
            "user_task = user-requested reminder/cron (default); self_check = AI self-scheduled one-shot follow-up to inspect a detached long-running background job (forces execute + once)",
        },
        prompt: {
          type: "string",
          description: "Reminder text (for notify) or check-in/execution instruction sent to AI when triggered (for execute). Required for create.",
        },
        kind: {
          type: "string",
          enum: ["once", "interval", "cron"],
          description: "Schedule type: once (delaySeconds or runAt), interval (intervalSeconds), or cron (cronExpr)",
        },
        delaySeconds: {
          type: "number",
          description: "For once: seconds from now (e.g. 120 for 2 minutes later). For self_check: use 60-180s first check to catch early crashes & measure speed, then ETA*0.65 clamped to 60-600s.",
        },
        runAt: {
          type: "string",
          description: "For once: explicit ISO timestamp with timezone offset (e.g. 2026-12-12T09:00:00+08:00)",
        },
        intervalSeconds: {
          type: "number",
          description: "For interval: repeat every N seconds (minimum 10)",
        },
        cronExpr: {
          type: "string",
          description: "For cron: 5-field local-time cron expression (e.g. '0 9 * * *' for daily 09:00)",
        },
        maxRuns: { type: "number", description: "Optional max executions before auto-completing" },
        pid: { type: "number", description: "For self_check: detached background process PID" },
        logPath: { type: "string", description: "For self_check: background log/status file path for tail inspection" },
        attempt: { type: "number", description: "For self_check: current check-in hop number (default 1)" },
        maxAttempts: { type: "number", description: "For self_check: max consecutive auto check-ins before reporting to user (default 24)" },
        estimatedSeconds: { type: "number", description: "For self_check: estimated total remaining seconds" },
        waitForResource: {
          type: "string",
          enum: ["heavy", "scan"],
          description:
            "For self_check when deferred by the host Traffic Light: set to 'heavy' or 'scan' so the scheduler wakes this room immediately as soon as that compute slot frees up (without waiting out the full delaySeconds).",
        },
        roomId: {
          type: "string",
          description: "Target room ID (defaults to active room). Employees may schedule user_task reports to managers allowed by a fixed route.",
        },
        personaId: { type: "string", description: "Optional assigned persona ID (defaults to active speaking partner)" },
        allRooms: { type: "boolean", description: "For list: set true to list tasks across all rooms" },
      },
      required: ["action"],
    },
  },
];

/**
 * Dynamically mounted ONLY when the external `ios-simulator` plugin is installed & enabled.
 * Zero token cost when disabled.
 */
export const IOS_SIMULATOR_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "tedcub_ios_sim_device",
    description:
      "Control the macOS headless iOS Simulator via Tedcub's external plugin (single-instance max-1 sim-gate). Supports status, boot, install_launch (.app + bundleId), shutdown, shutdown_all, and open_pane (reveals the live interactive simulator tab in Tedcub's right pane).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "boot", "install_launch", "shutdown", "shutdown_all", "open_pane"],
          description: "Device lifecycle operation",
        },
        udid: { type: "string", description: "Optional explicit simulator UDID" },
        deviceName: {
          type: "string",
          description: "Optional device name substring (e.g. 'iPhone 16 Pro' or 'iPhone Duo')",
        },
        appPath: { type: "string", description: "For install_launch: path to built .app bundle" },
        bundleId: { type: "string", description: "For install_launch: app bundle identifier to launch" },
        openPane: {
          type: "boolean",
          description: "Automatically open Tedcub's right-pane iOS Simulator tab (default true for boot/install_launch)",
        },
        force: { type: "boolean", description: "Force takeover if another lease is held" },
      },
      required: ["action"],
    },
  },
  {
    name: "tedcub_ios_sim_control",
    description:
      "Interact with the booted iOS Simulator: tap or swipe using normalized 0..1 coordinates, press hardware buttons (home/lock/side/siri), rotate orientation, adjust iPhone Duo hinge posture/angle, or toggle simulator-only mute.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["tap", "swipe", "button", "rotate", "hinge", "mute"],
          description: "Interaction type",
        },
        x: { type: "number", description: "Normalized X coordinate (0..1) for tap or swipe start" },
        y: { type: "number", description: "Normalized Y coordinate (0..1) for tap or swipe start" },
        toX: { type: "number", description: "Normalized end X coordinate (0..1) for swipe" },
        toY: { type: "number", description: "Normalized end Y coordinate (0..1) for swipe" },
        durationMs: { type: "number", description: "Swipe duration in ms (default 260)" },
        holdMs: { type: "number", description: "Tap hold duration in ms (default 80)" },
        button: {
          type: "string",
          enum: ["home", "lock", "side", "siri"],
          description: "Hardware button name for action='button'",
        },
        orientation: {
          type: "string",
          enum: ["portrait", "landscapeLeft", "landscapeRight", "portraitUpsideDown"],
          description: "Target orientation for action='rotate'",
        },
        posture: {
          type: "string",
          enum: ["closed", "half", "open"],
          description: "iPhone Duo posture preset for action='hinge'",
        },
        degrees: { type: "number", description: "iPhone Duo hinge angle 0..180 for action='hinge'" },
        muted: { type: "boolean", description: "Target mute state for action='mute'" },
      },
      required: ["action"],
    },
  },
  {
    name: "tedcub_ios_sim_screenshot",
    description:
      "Capture a PNG screenshot of the currently booted iOS Simulator and return its saved file path so you can inspect the UI directly.",
    inputSchema: {
      type: "object",
      properties: {
        outputPath: {
          type: "string",
          description: "Optional destination PNG file path (defaults to plugin screenshots folder)",
        },
        openPane: {
          type: "boolean",
          description: "Optionally reveal the right-pane simulator tab",
        },
      },
    },
  },
];

function jsonRpcResult(id: string | number | null | undefined, result: unknown): McpHttpResult {
  return {
    status: 200,
    body: {
      jsonrpc: "2.0",
      id: id ?? null,
      result,
    },
  };
}

function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
): McpHttpResult {
  return {
    status: 200,
    body: {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message },
    },
  };
}

function toolOk(text: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text }],
    isError: false,
  };
}

function toolErr(text: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text }],
    isError: true,
  };
}

function logAndReturnToolErr(
  kernel: SopKernel,
  toolName: string,
  args: Record<string, unknown>,
  text: string,
  roomId?: string | null,
): Record<string, unknown> {
  const argKeys = Object.keys(args);
  console.warn(
    `[MCPBridge:Error] tool=${toolName} keys=[${argKeys.join(",")}] err=${text}`,
  );
  try {
    kernel.recordToolError({
      timestamp: new Date().toISOString(),
      source: "mcp",
      toolName,
      ...(roomId ? { roomId } : {}),
      ...(argKeys.length > 0 ? { argKeys } : {}),
      error: text,
    });
  } catch {
    // never fail MCP call due to diagnostics disk write
  }
  return toolErr(text);
}

function pickStringArg(args: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function deriveAssetLabel(location: string): string {
  const trimmed = location.trim().replace(/\/+$/, "");
  if (!trimmed) return "asset";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const seg = u.pathname.split("/").filter(Boolean).pop();
      return seg ? `${u.hostname}/${seg}` : u.hostname;
    } catch {
      return trimmed.slice(0, 60);
    }
  }
  const clean = trimmed.replace(/^file:\/\//i, "");
  return path.basename(clean) || clean.slice(0, 60);
}

function resolveRoomId(kernel: SopKernel, explicitRoomId?: unknown, headerRoomId?: string): string | null {
  if (typeof explicitRoomId === "string" && explicitRoomId.trim()) {
    return explicitRoomId.trim();
  }
  if (headerRoomId && headerRoomId.trim()) {
    return headerRoomId.trim();
  }
  // No silent fallback to "the first room": an unidentified caller must never write into a random room (F12).
  return null;
}

/** Write-class tools may only touch the caller's own room (F10). Returns an error text when violated. */
function ownRoomWriteViolation(
  explicitRoomId: string,
  headerRoomId: string | undefined,
): string | null {
  if (explicitRoomId && headerRoomId && explicitRoomId !== headerRoomId) {
    return "无权修改其他房间的状态；只能操作当前房间（总管请用 tedcub_workspace 整理其他房间）。";
  }
  if (explicitRoomId && !headerRoomId) {
    return "缺少房间身份，拒绝写入指定房间。";
  }
  return null;
}

/**
 * Pure JSON-RPC 2.0 Streamable HTTP MCP handler for Tedcub memory & SOP tools.
 * Mounted at `/api/mcp` on the local Tedcub HTTP server and injected into `agy acp`
 * via `mcpServers: [{ type: "http", name: "tedcub-memory", url, headers }]`.
 */
export function handleTedcubMcpRequest(
  kernel: SopKernel,
  payload: unknown,
  context?: {
    defaultRoomId?: string;
    defaultPersonaId?: string;
    workspaceHost?: WorkspaceHost | null;
  },
): McpHttpResult {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return jsonRpcError(null, -32600, "Invalid JSON-RPC request object");
  }

  const req = payload as McpJsonRpcRequest;
  const method = String(req.method || "").trim();
  const hasId = req.id !== undefined && req.id !== null;

  if (!method) {
    return jsonRpcError(req.id, -32600, "Missing JSON-RPC method");
  }

  // Notifications without id receive 202 Accepted with empty body per MCP Streamable HTTP spec
  if (!hasId && method.startsWith("notifications/")) {
    return { status: 202, body: null };
  }

  if (method === "initialize") {
    const requestedVersion =
      typeof req.params?.protocolVersion === "string"
        ? req.params.protocolVersion
        : SUPPORTED_PROTOCOL_VERSION;
    return jsonRpcResult(req.id, {
      protocolVersion: requestedVersion || SUPPORTED_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: "tedcub-memory",
        version: "1.0.0",
      },
    });
  }

  if (method === "ping") {
    return jsonRpcResult(req.id, {});
  }

  if (method === "tools/list") {
    return jsonRpcResult(req.id, { tools: TEDCUB_MCP_TOOLS });
  }

  if (method === "tools/call") {
    const params = (req.params || {}) as {
      name?: string;
      arguments?: Record<string, unknown>;
    };
    const toolName = String(params.name || "").trim();
    const args = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;

    try {
      switch (toolName) {
        case "tedcub_query_chat_dataset":
        case "query_chat_dataset": {
          const limit = Math.max(1, Math.min(30, Number(args.limit) || 12));
          const queryArg = pickStringArg(args, ["query", "keyword", "q", "term", "search"]);
          const roomArg = pickStringArg(args, ["roomId", "room_id"]);
          const actorRoomId = context?.defaultRoomId;
          const restricted = tierOf(kernel, actorRoomId) === "user";
          if (roomArg && !canRead(kernel, actorRoomId, roomArg)) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, READ_DENIED_HINT, actorRoomId),
            );
          }
          let records = kernel.queryChatDataset({
            query: queryArg || undefined,
            roomId: roomArg || undefined,
            since: typeof args.since === "string" ? args.since : undefined,
            until: typeof args.until === "string" ? args.until : undefined,
            limit: restricted && !roomArg ? Math.min(200, limit * 8) : limit,
          });
          if (restricted && !roomArg) {
            records = records.filter((r) => canRead(kernel, actorRoomId, r.roomId)).slice(0, limit);
          }
          if (records.length === 0) {
            return jsonRpcResult(
              req.id,
              toolOk(
                restricted && !roomArg
                  ? "未在本房间与已授权房间中查到匹配记录（其他房间需老板 @ 授权后才能查看）。"
                  : "未在本地 chat.db 中查到匹配记录。",
              ),
            );
          }
          const text = records
            .map(
              (r) =>
                `[${r.createdAt.replace("T", " ").slice(0, 19)}] [${r.roomName} (${r.roomId})] ${r.role === "user" ? "用户" : r.personaName || "助手"}: ${r.content.slice(0, 280)}`,
            )
            .join("\n");
          return jsonRpcResult(
            req.id,
            toolOk(
              restricted && !roomArg
                ? `${text}\n（仅检索了本房间与已授权房间；其他房间需老板 @ 授权。）`
                : text,
            ),
          );
        }

        case "tedcub_search_chat_history":
        case "search_chat_history": {
          const query = pickStringArg(args, ["query", "keyword", "q", "term", "search"]);
          if (!query) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, "query is required", context?.defaultRoomId),
            );
          }
          const targetRoomId = resolveRoomId(
            kernel,
            pickStringArg(args, ["roomId", "room_id"]),
            context?.defaultRoomId,
          );
          if (!targetRoomId) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, "No active room found", context?.defaultRoomId),
            );
          }
          if (!canRead(kernel, context?.defaultRoomId, targetRoomId)) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, READ_DENIED_HINT, context?.defaultRoomId),
            );
          }
          const limit = Math.max(1, Math.min(20, Number(args.limit) || 8));
          const hits = kernel.searchChatHistory(targetRoomId, query, limit);
          if (hits.length === 0) {
            return jsonRpcResult(req.id, toolOk(`当前房间未找到包含「${query}」的历史消息。`));
          }
          const text = hits
            .map(
              (h) =>
                `[${h.createdAt.replace("T", " ").slice(0, 16)}] [${h.segmentId}] ${h.role === "user" ? "用户" : h.personaName || "助手"}: ${h.content.slice(0, 280)}`,
            )
            .join("\n");
          return jsonRpcResult(req.id, toolOk(text));
        }

        case "tedcub_get_hot_context":
        case "get_hot_context": {
          const targetRoomId = resolveRoomId(
            kernel,
            pickStringArg(args, ["roomId", "room_id"]),
            context?.defaultRoomId,
          );
          const hot = kernel.getHotContext();
          const hub = kernel.getHubSnapshot();
          const projects = hot.projects.slice(0, 10);
          const scripts = hot.scripts.slice(0, 8);
          const decisions = hot.decisions.slice(0, 8);
          const recentChats = buildRecentChatsSummary(kernel.listRooms(), {
            excludeRoomId: targetRoomId || undefined,
            limit: 10,
          });
          const payloadOut = {
            hotContextPath: kernel.getHotContextPath(),
            defaultWorkDir: kernel.resolveDefaultWorkDir(targetRoomId || undefined),
            mounts: hub.mounts,
            projects,
            scripts,
            decisions,
            recentChats,
            activeProjects: projects,
            recentAssets: scripts,
            recentDecisions: decisions,
          };
          return jsonRpcResult(req.id, toolOk(JSON.stringify(payloadOut, null, 2)));
        }

        case "tedcub_register_asset":
        case "tedcub_register_logical_asset":
        case "register_logical_asset":
        case "register_asset": {
          const assetRoomArg = pickStringArg(args, ["roomId", "room_id"]);
          const assetViolation = ownRoomWriteViolation(assetRoomArg, context?.defaultRoomId);
          if (assetViolation) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, assetViolation, context?.defaultRoomId),
            );
          }
          const targetRoomId = resolveRoomId(kernel, assetRoomArg, context?.defaultRoomId);
          const rawItems: Record<string, unknown>[] = Array.isArray(args.assets)
            ? args.assets.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
            : args.asset && typeof args.asset === "object" && !Array.isArray(args.asset)
              ? [args.asset as Record<string, unknown>]
              : [args];

          const registered: string[] = [];
          for (const item of rawItems) {
            let location = pickStringArg(item, [
              "location",
              "path",
              "filePath",
              "file_path",
              "filepath",
              "asset",
              "resource",
              "value",
              "url",
              "uri",
              "href",
              "target",
              "dir",
              "directory",
            ]);
            if (location.startsWith("file://")) {
              try {
                location = decodeURIComponent(location.replace(/^file:\/\//, ""));
              } catch {
                location = location.replace(/^file:\/\//, "");
              }
            }
            if (!location) continue;
            const label =
              pickStringArg(item, ["label", "name", "title", "alias"]) ||
              deriveAssetLabel(location);
            const rawKind = String(item.kind || args.kind || "").trim().toLowerCase();
            const inferredKind = /^https?:\/\//i.test(location)
              ? "url"
              : rawKind === "dir" || rawKind === "directory"
                ? "folder"
                : rawKind;
            const kind = (["file", "folder", "url", "note"].includes(inferredKind)
              ? inferredKind
              : "file") as "file" | "folder" | "url" | "note";

            if (targetRoomId && kernel.getRoom(targetRoomId)) {
              kernel.registerAsset(targetRoomId, { label, location, kind });
            } else {
              const explicitTopic = pickStringArg(item, ["topic", "purpose"]) || undefined;
              kernel.recordHotPath({
                filePath: location,
                purpose: label,
                topic: explicitTopic,
                roomWorkspacePaths: [],
              });
            }
            if (item.pin === true || args.pin === true) {
              kernel.pinHotProject(location, label);
            }
            registered.push(`${label} -> ${location}`);
          }

          if (registered.length === 0) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(
                kernel,
                toolName,
                args,
                "location (or path/url) is required",
                targetRoomId,
              ),
            );
          }
          return jsonRpcResult(
            req.id,
            toolOk(`已登记资产并同步到 hot-context：${registered.join("；")}`),
          );
        }

        case "tedcub_update_sop_state":
        case "update_sop_state": {
          const sopRoomArg = pickStringArg(args, ["roomId", "room_id"]);
          const sopViolation = ownRoomWriteViolation(sopRoomArg, context?.defaultRoomId);
          if (sopViolation) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, sopViolation, context?.defaultRoomId),
            );
          }
          const targetRoomId = resolveRoomId(kernel, sopRoomArg, context?.defaultRoomId);
          if (!targetRoomId || !kernel.getRoom(targetRoomId)) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, "Target room not found", targetRoomId),
            );
          }
          const patch: Record<string, unknown> = {};
          const goalArg = pickStringArg(args, ["goal"]);
          const stepArg = pickStringArg(args, ["currentStep", "current_step", "step"]);
          const decisionArg = pickStringArg(args, ["lastDecision", "last_decision", "decision"]);
          if (goalArg) patch.goal = goalArg;
          if (stepArg) patch.currentStep = stepArg;
          if (decisionArg) patch.lastDecision = decisionArg;
          if (
            typeof args.status === "string" &&
            ["idle", "running", "waiting_approval", "done"].includes(args.status)
          ) {
            patch.status = args.status;
          }
          const updated = kernel.updateRunState(targetRoomId, patch as any);
          if (decisionArg) {
            const partner =
              updated.personas.find((p) => p.id === updated.activePersonaId)?.name ||
              updated.personas[0]?.name ||
              updated.name;
            kernel.recordHotDecision({
              decision: decisionArg,
              roomName: updated.name,
              partnerName: partner,
            });
          }
          return jsonRpcResult(
            req.id,
            toolOk(
              `SOP 状态已更新：goal=${updated.runState.goal} | step=${updated.runState.currentStep} | lastDecision=${updated.runState.lastDecision}`,
            ),
          );
        }

        case "tedcub_append_trail":
        case "append_trail": {
          const sign = String(args.sign || "").trim() as TrailSign;
          const target = pickStringArg(args, ["target", "slug", "channel", "domain"]);
          const note = pickStringArg(args, ["note", "reason", "message", "detail"]);
          if (!["+", "-", "x", "~", "!"].includes(sign) || !target || !note) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(
                kernel,
                toolName,
                args,
                "sign (+/-/x/~/!), target, and note are required",
                context?.defaultRoomId,
              ),
            );
          }
          const hubConnected = kernel.getHubSnapshot().connected;
          const targetHub =
            typeof args.targetHub === "boolean" ? args.targetHub : hubConnected;
          const rawEv =
            args.evidence && typeof args.evidence === "object"
              ? (args.evidence as Record<string, unknown>)
              : undefined;
          const appendRes = kernel.appendTrailSafe(sign, target, note, {
            until: typeof args.until === "string" && args.until.trim() ? args.until.trim() : undefined,
            req: Array.isArray(args.req) ? args.req.map(String).filter(Boolean) : undefined,
            targetHub,
            roomId: context?.defaultRoomId,
            evidence: rawEv
              ? {
                  lastToolName: typeof rawEv.lastToolName === "string" ? rawEv.lastToolName : undefined,
                  lastToolOk: typeof rawEv.lastToolOk === "boolean" ? rawEv.lastToolOk : undefined,
                  lastVerifyPassed:
                    typeof rawEv.lastVerifyPassed === "boolean" ? rawEv.lastVerifyPassed : undefined,
                  andonActive: typeof rawEv.andonActive === "boolean" ? rawEv.andonActive : undefined,
                  requireVerifiedForPositive:
                    typeof rawEv.requireVerifiedForPositive === "boolean"
                      ? rawEv.requireVerifiedForPositive
                      : undefined,
                }
              : undefined,
            force: args.force === true,
            allowLocalPaths: args.allowLocalPaths === true,
          });
          if (!appendRes.ok || !appendRes.entry) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(
                kernel,
                toolName,
                args,
                `[${appendRes.ruleId || "governance_blocked"}] ${appendRes.error || "append_trail blocked by anti-poisoning governance"}`,
                context?.defaultRoomId,
              ),
            );
          }
          const entry = appendRes.entry;
          return jsonRpcResult(
            req.id,
            toolOk(
              `已写入痕量（${targetHub ? "SOP 中枢 trails.log" : "本地 trails.log"}）：[${entry.sign}] ${entry.target} - ${entry.note}`,
            ),
          );
        }

        case "tedcub_sop_backprop":
        case "sop_backprop": {
          const unitRef = pickStringArg(args, ["unitRef", "unit_ref", "unit", "ref"]);
          const note = pickStringArg(args, ["note", "lesson", "content", "detail"]);
          const title =
            pickStringArg(args, ["title", "name"]) || note.slice(0, 40);
          if (!unitRef || !title || !note) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(
                kernel,
                toolName,
                args,
                "unitRef, title, and note are required",
                context?.defaultRoomId,
              ),
            );
          }
          const res = kernel.backpropFieldNote(unitRef, title, note, {
            allowLocalPaths: args.allowLocalPaths === true,
          });
          if (!res.ok) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(
                kernel,
                toolName,
                args,
                res.ruleId ? `[${res.ruleId}] ${res.error || "backprop blocked"}` : res.error || "backprop failed",
                context?.defaultRoomId,
              ),
            );
          }
          return jsonRpcResult(
            req.id,
            toolOk(
              res.skippedDuplicate
                ? `Field Note 已存在于 ${res.unitRef}，自动去重跳过。`
                : `已沉淀 Field Note 到 ${res.unitRef}（共 ${res.fieldNotesCount ?? "?"} 条）：${res.entry || ""}`,
            ),
          );
        }

        case "tedcub_sop_update_run":
        case "sop_update_run": {
          const runId = pickStringArg(args, ["runId", "run_id"]);
          if (!runId) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, "runId is required", context?.defaultRoomId),
            );
          }
          const action = args.action === "init" ? "init" : "update";
          const res = kernel.upsertSopRun({
            action,
            runId,
            masterId: typeof args.masterId === "string" ? args.masterId.trim() : undefined,
            stage: typeof args.stage === "string" ? args.stage.trim() : undefined,
            status: typeof args.status === "string" ? args.status.trim() : undefined,
            unit: typeof args.unit === "string" ? args.unit.trim() : undefined,
            unitStatus: typeof args.unitStatus === "string" ? args.unitStatus.trim() : undefined,
            note: typeof args.note === "string" ? args.note.trim() : undefined,
            artifact: typeof args.artifact === "string" ? args.artifact.trim() : undefined,
            blocker: typeof args.blocker === "string" ? args.blocker.trim() : undefined,
            clearBlockers: args.clearBlockers === true,
            archive: args.archive === true,
          });
          if (!res.ok) {
            return jsonRpcResult(
              req.id,
              logAndReturnToolErr(kernel, toolName, args, res.error || "run.yaml update failed", context?.defaultRoomId),
            );
          }
          return jsonRpcResult(req.id, toolOk(JSON.stringify(res, null, 2)));
        }

        case "tedcub_schedule":
        case "schedule_task": {
          const res = executeTedcubScheduleTool(
            kernel,
            context?.defaultRoomId,
            args as TedcubScheduleParams,
            context?.defaultPersonaId,
            {
              fixedRoutes: context?.workspaceHost?.fixedRoutes?.(),
              maxHops: context?.workspaceHost?.maxRouteHops?.(),
            },
          );
          return jsonRpcResult(
            req.id,
            res.ok
              ? toolOk(res.text)
              : logAndReturnToolErr(kernel, toolName, args, res.text, context?.defaultRoomId),
          );
        }

        default:
          logAndReturnToolErr(kernel, toolName, args, `Unknown tool: ${toolName}`, context?.defaultRoomId);
          return jsonRpcError(req.id, -32601, `Unknown tool: ${toolName}`);
      }
    } catch (err) {
      const msg = (err as Error).message || String(err);
      return jsonRpcResult(
        req.id,
        logAndReturnToolErr(kernel, toolName, args, msg, context?.defaultRoomId),
      );
    }
  }

  return jsonRpcError(req.id, -32601, `Method not found: ${method}`);
}

/** Per-call context for the Tedcub tool surface (identical for every access channel). */
export interface TedcubToolSurfaceContext {
  defaultRoomId?: string;
  defaultPersonaId?: string;
  iosSimulatorPlugin?: IosSimulatorPluginManager | null;
  coreCapabilities?: CoreCapabilitiesManager | null;
  /** Host callbacks for tedcub_workspace (manager-only tool; hidden from every other room). */
  workspaceHost?: WorkspaceHost | null;
  /** Host callbacks for native workflow-runner tools (tedcub_workflow / tedcub_workflow_submit_review). */
  workflowHost?: WorkflowToolHost | null;
  /** Host runtime callbacks shared with every channel via the host tool registry. */
  runtimeHost?: RuntimeHost | null;
}

/**
 * THE Tedcub tool surface — single source of truth for what any external brain (CLI agent over MCP,
 * or model API through the in-process runtime) can ask the Tedcub host to do. Channels are just
 * transports over this list; they must never hand-maintain their own copies.
 */
const READONLY_WORKFLOW_TOOLS = new Set([
  "tedcub_query_chat_dataset", "tedcub_search_chat_history", "tedcub_get_hot_context",
  "tedcub_workflow", "tedcub_workflow_submit_review",
]);

export function signTedcubMcpCaller(secret: string, roomId: string, personaId?: string): string {
  return createHmac("sha256", secret).update(JSON.stringify([roomId, personaId ?? ""])).digest("hex");
}

export function verifyTedcubMcpCaller(secret: string, bearer: string, roomId: string, personaId?: string): boolean {
  const expected = Buffer.from(`Bearer ${signTedcubMcpCaller(secret, roomId, personaId)}`);
  const actual = Buffer.from(bearer);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function listTedcubToolSurface(
  kernel: SopKernel,
  context?: TedcubToolSurfaceContext,
): McpToolDefinition[] {
  const simEnabled = Boolean(context?.iosSimulatorPlugin?.isEnabled());
  const coreCaps = context?.coreCapabilities ?? null;
  const isManagerCaller =
    Boolean(context?.workspaceHost) && tierOf(kernel, context?.defaultRoomId) === "sudo";
  const base: McpToolDefinition[] = simEnabled
    ? [...TEDCUB_MCP_TOOLS, ...IOS_SIMULATOR_MCP_TOOLS]
    : [...TEDCUB_MCP_TOOLS];
  if (coreCaps?.isBrowserEnabled()) {
    const def = CORE_CAPABILITY_MCP_TOOLS.find((t) => t.name === "tedcub_browser_control");
    if (def) base.push(def);
  }
  if (coreCaps?.isDesktopEnabled()) {
    const def = CORE_CAPABILITY_MCP_TOOLS.find((t) => t.name === "tedcub_desktop_control");
    if (def) base.push(def);
  }
  // Zero extra tokens for everyone who is not a manager: the tool simply does not exist for them.
  const withManager = isManagerCaller ? [...base, TEDCUB_WORKSPACE_TOOL] : base;
  const callerRoom = context?.defaultRoomId ? kernel.getRoom(context.defaultRoomId) : null;
  const fixedRoutes = callerRoom && tierOf(kernel, callerRoom.id) === "user"
    ? context?.workspaceHost?.fixedRoutes?.()
    : undefined;
  if (fixedRoutes?.length && callerRoom) {
    const targets = [...new Set(fixedRoutes.map((rule) => rule.toRoomId))]
      .filter((roomId) => canWake(kernel, callerRoom.id, roomId, { fixedRoutes }).viaFixedRoute)
      .map((roomId) => ({ roomId, name: kernel.getRoom(roomId)?.name }));
    const scheduleIndex = withManager.findIndex((tool) => tool.name === "tedcub_schedule");
    if (targets.length && scheduleIndex >= 0) {
      const schedule = withManager[scheduleIndex];
      withManager[scheduleIndex] = {
        ...schedule,
        description: `${schedule.description} Fixed-route report destinations (name and roomId): ${JSON.stringify(targets)}. To send a one-time report without waking the manager, use action="create", purpose="user_task", mode="notify", kind="once", and set roomId to the requested destination.`,
      };
    }
  }
  const isWorkflowStageRoom = callerRoom?.subRoomOrigin === "workflow";
  const isWorkflowReviewRoom =
    isWorkflowStageRoom && callerRoom?.workflowMeta?.stage === "review";
  if (context?.workflowHost) {
    if (isWorkflowReviewRoom) {
      withManager.push(TEDCUB_WORKFLOW_SUBMIT_REVIEW_TOOL, TEDCUB_WORKFLOW_TOOL);
    } else {
      withManager.push(TEDCUB_WORKFLOW_TOOL);
    }
  }
  const hostTools: McpToolDefinition[] = listHostTools({
    kernel,
    roomId: context?.defaultRoomId,
    personaId: context?.defaultPersonaId,
    runtimeHost: context?.runtimeHost ?? null,
  }).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  const tools = [...withManager, ...hostTools];
  return isReadOnlyWorkflowRoom(callerRoom)
    ? tools.filter((tool) => READONLY_WORKFLOW_TOOLS.has(tool.name))
    : tools;
}

/** Executes one Tedcub tool through the same code path every channel uses. */
export async function callTedcubTool(
  kernel: SopKernel,
  name: string,
  args: Record<string, unknown>,
  context?: TedcubToolSurfaceContext,
): Promise<{ ok: boolean; text: string }> {
  const res = await handleTedcubMcpRequestAsync(
    kernel,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    context,
  );
  const body = (res.body || {}) as {
    result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (body.error) return { ok: false, text: body.error.message || `工具 ${name} 调用失败` };
  const text = (body.result?.content || [])
    .map((c) => (typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n");
  return { ok: body.result?.isError !== true, text };
}

/**
 * Async MCP handler extending `handleTedcubMcpRequest` with conditionally mounted external plugins
 * (e.g., `ios-simulator`: 0 tools exposed when disabled, 3 compact tools when enabled).
 */
export async function handleTedcubMcpRequestAsync(
  kernel: SopKernel,
  payload: unknown,
  context?: TedcubToolSurfaceContext,
): Promise<McpHttpResult> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return jsonRpcError(null, -32600, "Invalid JSON-RPC request object");
  }

  const req = payload as McpJsonRpcRequest;
  const method = String(req.method || "").trim();
  const simPlugin = context?.iosSimulatorPlugin ?? null;
  const simEnabled = Boolean(simPlugin?.isEnabled());

  const isManagerCaller =
    Boolean(context?.workspaceHost) && tierOf(kernel, context?.defaultRoomId) === "sudo";

  const hostCtx: HostToolContext = {
    kernel,
    roomId: context?.defaultRoomId,
    personaId: context?.defaultPersonaId,
    runtimeHost: context?.runtimeHost ?? null,
  };

  if (method === "tools/list") {
    return jsonRpcResult(req.id, { tools: listTedcubToolSurface(kernel, context) });
  }

  if (method === "tools/call") {
    const params = (req.params || {}) as {
      name?: string;
      arguments?: Record<string, unknown>;
    };
    const toolName = String(params.name || "").trim();
    const callerRoom = context?.defaultRoomId ? kernel.getRoom(context.defaultRoomId) : null;
    if (isReadOnlyWorkflowRoom(callerRoom) && !READONLY_WORKFLOW_TOOLS.has(toolName)) {
      return jsonRpcResult(req.id, toolErr("只读工作流阶段无权调用此工具。"));
    }
    const hostRes = await executeHostTool(
      toolName,
      hostCtx,
      (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>,
    );
    if (hostRes) {
      return jsonRpcResult(req.id, hostRes.ok ? toolOk(hostRes.text) : toolErr(hostRes.text));
    }
    if (toolName === "tedcub_workflow") {
      if (!context?.workflowHost) {
        return jsonRpcResult(req.id, toolErr("工作流引擎尚未初始化，请稍后重试。"));
      }
      const wfArgs = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;
      try {
        const res = await executeWorkflowTool(kernel, context.defaultRoomId, wfArgs, context.workflowHost);
        return jsonRpcResult(req.id, res.ok ? toolOk(res.text) : toolErr(res.text));
      } catch (err) {
        return jsonRpcResult(req.id, toolErr((err as Error).message || String(err)));
      }
    }
    if (toolName === "tedcub_workflow_submit_review") {
      if (!context?.workflowHost) {
        return jsonRpcResult(req.id, toolErr("工作流引擎尚未初始化，请稍后重试。"));
      }
      const revArgs = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;
      try {
        const res = await executeWorkflowSubmitReviewTool(context.defaultRoomId, revArgs, context.workflowHost);
        return jsonRpcResult(req.id, res.ok ? toolOk(res.text) : toolErr(res.text));
      } catch (err) {
        return jsonRpcResult(req.id, toolErr((err as Error).message || String(err)));
      }
    }
    if (toolName === "tedcub_workspace") {
      if (!isManagerCaller || !context?.workspaceHost) {
        return jsonRpcResult(req.id, toolErr("权限不足：只有被老板任命为「主管」的搭档才能使用 tedcub_workspace。"));
      }
      const wsArgs = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as WorkspaceToolParams;
      try {
        const res = await executeWorkspaceTool(kernel, context.defaultRoomId, wsArgs, context.workspaceHost);
        return jsonRpcResult(req.id, res.ok ? toolOk(res.text) : toolErr(res.text));
      } catch (err) {
        return jsonRpcResult(req.id, toolErr((err as Error).message || String(err)));
      }
    }
    if (
      toolName === "tedcub_browser_control" ||
      toolName === "tedcub_desktop_control"
    ) {
      const coreCaps = context?.coreCapabilities ?? null;
      if (!coreCaps) {
        return jsonRpcResult(
          req.id,
          toolErr("核心操控托管未初始化，请稍后重试。"),
        );
      }
      const args = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as { tool?: string; args?: Record<string, unknown> };
      const targetTool = String(args.tool || "list_tools").trim();
      const targetArgs = (args.args && typeof args.args === "object" ? args.args : {}) as Record<string, unknown>;
      const res =
        toolName === "tedcub_browser_control"
          ? await coreCaps.callBrowserTool(targetTool, targetArgs)
          : await coreCaps.callDesktopTool(targetTool, targetArgs);
      return jsonRpcResult(req.id, res.ok ? toolOk(res.text) : toolErr(res.text));
    }
    if (
      toolName === "tedcub_ios_sim_device" ||
      toolName === "tedcub_ios_sim_control" ||
      toolName === "tedcub_ios_sim_screenshot"
    ) {
      if (!simPlugin || !simEnabled) {
        return jsonRpcResult(
          req.id,
          toolErr("iOS 模拟器插件当前未安装或未启用，请先在「设置 → 能力与扩展」中安装并开启。"),
        );
      }
      const args = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;
      try {
        if (toolName === "tedcub_ios_sim_device") {
          const res = await simPlugin.executeDeviceTool(args as unknown as IosSimDeviceToolParams);
          return jsonRpcResult(req.id, res.ok ? toolOk(res.text) : toolErr(res.text));
        }
        if (toolName === "tedcub_ios_sim_control") {
          const res = await simPlugin.executeControlTool(args as unknown as IosSimControlToolParams);
          return jsonRpcResult(req.id, res.ok ? toolOk(res.text) : toolErr(res.text));
        }
        const res = await simPlugin.executeScreenshotTool(
          args as unknown as IosSimScreenshotToolParams,
        );
        return jsonRpcResult(req.id, res.ok ? toolOk(res.text) : toolErr(res.text));
      } catch (err) {
        return jsonRpcResult(req.id, toolErr((err as Error).message || String(err)));
      }
    }
  }

  return handleTedcubMcpRequest(kernel, payload, context);
}
