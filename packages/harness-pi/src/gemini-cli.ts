import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type {
  AppLocale,
  ExecutionStep,
  InteractivePromptPayload,
  TaskPlanStep,
  ThinkingEffort,
  StepTokenUsage,
} from "@chat-sop/sop-kernel";
import type {
  AuthorizationResult,
  PermissionOptionMeta,
} from "@chat-sop/harness-auth";
import { AGY_PLUGIN_PRESET_MODELS } from "@chat-sop/provider-plugins";
import {
  disposeAgyAcpDaemonForRoom,
  disposeAgyAcpDaemons,
  runAgyAcpTurn,
} from "./agy-acp-client.js";
import { killProcessTree, processGuard, resolvePlatformSpawn } from "./process-guard.js";
import {
  formatInteractivePromptFallbackText,
  interactivePromptSignature,
  isInteractivePromptToolName,
  normalizeInteractivePromptPayload,
} from "./interactive-prompt-parser.js";
import { isPlanToolName, normalizePlanPayload, planSignature } from "./plan-parser.js";

export { disposeAgyAcpDaemonForRoom, disposeAgyAcpDaemons };

export interface AcpMcpServerHeader {
  name: string;
  value: string;
}

export interface AcpMcpServerEnvVar {
  name: string;
  value: string;
}

export type AcpMcpServerConfig =
  | {
      type: "http";
      name: string;
      url: string;
      headers?: AcpMcpServerHeader[];
    }
  | {
      type: "stdio";
      name: string;
      command: string;
      args?: string[];
      env?: AcpMcpServerEnvVar[];
    };

export interface RawAgyToolCallEvent {
  callId: string;
  toolName: string;
  status: string;
  rawInput: Record<string, unknown>;
  paths: string[];
  command?: string;
}

export interface AgyPermissionPrompt {
  callId?: string;
  toolName: string;
  title: string;
  detail?: string;
  command?: string;
  targetPaths?: string[];
  rawInput?: Record<string, unknown>;
  rawOptions: PermissionOptionMeta[];
  /** Invoked only when the permission check actually pauses for interactive user approval. */
  onPending?: () => void;
}

export interface AgyCliRunOptions {
  model: string;
  prompt: string;
  /** Owning room ID used for per-room process-group isolation and whitelist reaping. */
  roomId?: string;
  /** Optional sub-scope key (e.g. `groupId::personaId`) for parallel member runs under one roomId. */
  daemonScopeKey?: string;
  existingSessionId?: string;
  cwd?: string;
  /** Optional HTTP MCP servers appended into ACP session/new and session/resume (merges with host MCPs). */
  mcpServers?: AcpMcpServerConfig[];
  effort?: ThinkingEffort;
  supportsMaxEffort?: boolean;
  /** Optional room auth preset mapped to external CLI non-interactive permission/sandbox flags. */
  authPreset?: "readonly" | "workspace" | "full-auto";
  additionalDirectories?: string[];
  readOnlyWorkflow?: boolean;
  isolatedDecision?: boolean;
  transport?: "acp" | "stream-json";
  /** Legacy hard wall-clock timeout override (kept for short jobs like summary/tests). */
  timeoutMs?: number;
  /** Inactivity watchdog timeout while waiting on LLM/thinking with no active tool (resets on every live event; paused during user approval). Default 180s. */
  idleTimeoutMs?: number;
  /** Silence ceiling while a tool call is actively running with zero detected subprocess/CPU activity. Default 10 minutes (600s). */
  toolIdleTimeoutMs?: number;
  /** Maximum total wall-clock cap for active multi-step turns. Default 30 minutes (1800s). */
  maxTimeoutMs?: number;
  locale?: AppLocale;
  signal?: AbortSignal;
  /**
   * In-turn watermark gate (tokens). When the black-box session's estimated context crosses this at a
   * tool boundary, the runner stops with `timeoutReason = "context_rollover"` so the engine can continue
   * in a fresh session with a baton. 0/undefined disables.
   */
  midTurnRolloverTokens?: number;
  onDelta?: (delta: string) => void;
  onStatus?: (status: string) => void;
  onStep?: (step: ExecutionStep) => void;
  /** Invoked on raw ACP tool_call / tool_call_update BEFORE display truncation (for full asset capture & [x] guard). */
  onRawToolCall?: (ev: RawAgyToolCallEvent) => { blocked?: boolean; reason?: string; abortTurn?: boolean } | void;
  onPlanUpdate?: (steps: TaskPlanStep[]) => void;
  onInteractivePrompt?: (prompt: InteractivePromptPayload) => void;
  onPermissionRequest?: (req: AgyPermissionPrompt) => Promise<AuthorizationResult>;
}

export interface AgyCliRunResult {
  ok: boolean;
  aborted?: boolean;
  timedOut?: boolean;
  timeoutReason?: "idle" | "tool_idle" | "max_wall_clock" | "loop_detected" | "context_rollover";
  permissionDenied?: boolean;
  /** True when ACP aborted the sub-turn solely due to a SOP `[x]` guardrail rejection (safe to auto-continue). */
  sopGuardBlocked?: boolean;
  sopGuardReason?: string;
  /** True when ACP aborted the sub-turn due to host compute traffic-light deferral (safe to auto-continue / schedule wakeup). */
  resourceDeferred?: boolean;
  resourceDeferredKind?: "heavy" | "scan";
  resourceDeferredReason?: string;
  /** True when ACP aborted the sub-turn due to a deterministic policy firewall denial (e.g. .env rule). */
  policyGuardBlocked?: boolean;
  policyGuardReason?: string;
  /** True when ACP terminated mid-task with zero closing text after a denial or terminal tool error. */
  abortedMidTask?: boolean;
  text: string;
  sessionId: string;
  resumed: boolean;
  ttftMs: number | null;
  durationMs: number;
  lastStepUsage?: StepTokenUsage;
  turnUsage?: StepTokenUsage;
  contextWindow?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  steps: ExecutionStep[];
  rawToolCalls?: RawAgyToolCallEvent[];
  interactivePrompt?: InteractivePromptPayload;
  error?: string;
}

export interface AgyUsageTracker {
  observe: (usageObj: unknown) => {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
  };
  finalize: (completedToolCount: number) => {
    turnUsage?: StepTokenUsage;
    lastStepUsage?: StepTokenUsage;
  };
}

function nonNegFinite(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Tracks real model-reported token usage for Antigravity ACP / stream-json runs.
 * - Never fabricates usage from fallback text estimates.
 * - Produces `turnUsage` whenever the provider reported real prompt/cache tokens.
 * - Produces `lastStepUsage` only when a single-step delta was observed or the turn
 *   had zero tool calls (avoiding inflating context occupancy with multi-tool cumulative sums).
 */
export function createAgyUsageTracker(): AgyUsageTracker {
  let measured = false;
  let observeCount = 0;
  let maxRawInput = 0;
  let maxFresh = 0;
  let maxCache = 0;
  let maxOut = 0;
  let observedDeltaStep: StepTokenUsage | undefined;

  return {
    observe(usageObj: unknown) {
      if (!usageObj || typeof usageObj !== "object") {
        return { inputTokens: maxRawInput, outputTokens: maxOut, cacheReadTokens: maxCache };
      }
      const u = usageObj as Record<string, unknown>;
      const inTok = nonNegFinite(
        u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens,
      );
      const outTok = nonNegFinite(
        u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens,
      );
      const cacheTok = nonNegFinite(
        u.cachedReadTokens ?? u.cacheReadTokens ?? u.cache_read_tokens ?? u.cache_read_input_tokens,
      );
      const cacheWriteTok = nonNegFinite(
        u.cacheWriteTokens ?? u.cache_write_tokens ?? u.cache_creation_input_tokens,
      );

      const freshTok = inTok + cacheWriteTok;
      if (freshTok + cacheTok + outTok <= 0) {
        return { inputTokens: maxRawInput, outputTokens: maxOut, cacheReadTokens: maxCache };
      }

      measured = true;
      observeCount += 1;
      const prevFresh = maxFresh;
      const prevCache = maxCache;
      const prevOut = maxOut;

      if (inTok > 0) maxRawInput = Math.max(maxRawInput, inTok);
      if (freshTok > 0) maxFresh = Math.max(maxFresh, freshTok);
      if (cacheTok > 0) maxCache = Math.max(maxCache, cacheTok);
      if (outTok > 0) maxOut = Math.max(maxOut, outTok);

      if (observeCount >= 2 && maxFresh + maxCache > prevFresh + prevCache) {
        const deltaFresh = Math.max(0, maxFresh - prevFresh);
        const deltaCache = Math.max(0, maxCache - prevCache);
        const deltaOut = Math.max(0, maxOut - prevOut);
        if (deltaFresh + deltaCache > 0) {
          observedDeltaStep = {
            freshInputTokens: deltaFresh,
            cacheReadTokens: deltaCache,
            outputTokens: deltaOut,
          };
        }
      }

      return { inputTokens: maxRawInput, outputTokens: maxOut, cacheReadTokens: maxCache };
    },
    finalize(completedToolCount: number) {
      if (!measured || maxFresh + maxCache <= 0) {
        return { turnUsage: undefined, lastStepUsage: undefined };
      }
      const turnUsage: StepTokenUsage = {
        freshInputTokens: maxFresh,
        cacheReadTokens: maxCache,
        outputTokens: maxOut,
      };
      const lastStepUsage =
        observedDeltaStep ?? (completedToolCount <= 0 ? turnUsage : undefined);
      return { turnUsage, lastStepUsage };
    },
  };
}

function parsePositiveEnvMs(name: string, fallbackMs: number): number {
  const raw = process.env[name];
  if (!raw) return fallbackMs;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallbackMs;
}

export const DEFAULT_TURN_IDLE_TIMEOUT_MS = parsePositiveEnvMs("AGY_IDLE_TIMEOUT_MS", 300_000);
export const DEFAULT_TOOL_IDLE_TIMEOUT_MS = parsePositiveEnvMs("AGY_TOOL_IDLE_TIMEOUT_MS", 600_000);
export const DEFAULT_TURN_MAX_TIMEOUT_MS = parsePositiveEnvMs("AGY_MAX_TURN_TIMEOUT_MS", 2_700_000);

export function resolveTurnTimeouts(opts: {
  timeoutMs?: number;
  idleTimeoutMs?: number;
  toolIdleTimeoutMs?: number;
  maxTimeoutMs?: number;
}): { idleTimeoutMs: number; toolIdleTimeoutMs: number; maxTimeoutMs: number } {
  const hasExplicitLegacy = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0;
  const hasExplicitMax = typeof opts.maxTimeoutMs === "number" && opts.maxTimeoutMs > 0;
  const hasExplicitIdle = typeof opts.idleTimeoutMs === "number" && opts.idleTimeoutMs > 0;
  const hasExplicitToolIdle =
    typeof opts.toolIdleTimeoutMs === "number" && opts.toolIdleTimeoutMs > 0;

  if (hasExplicitLegacy && !hasExplicitMax) {
    const legacy = Math.floor(opts.timeoutMs!);
    const idle = hasExplicitIdle ? Math.min(Math.floor(opts.idleTimeoutMs!), legacy) : legacy;
    const toolIdle = hasExplicitToolIdle
      ? Math.min(Math.floor(opts.toolIdleTimeoutMs!), legacy)
      : legacy;
    return { idleTimeoutMs: idle, toolIdleTimeoutMs: toolIdle, maxTimeoutMs: legacy };
  }

  const idleTimeoutMs = hasExplicitIdle
    ? Math.floor(opts.idleTimeoutMs!)
    : parsePositiveEnvMs("AGY_IDLE_TIMEOUT_MS", DEFAULT_TURN_IDLE_TIMEOUT_MS);
  const rawMax = hasExplicitMax
    ? Math.floor(opts.maxTimeoutMs!)
    : parsePositiveEnvMs("AGY_MAX_TURN_TIMEOUT_MS", DEFAULT_TURN_MAX_TIMEOUT_MS);
  const maxTimeoutMs = Math.max(idleTimeoutMs, rawMax);
  const rawToolIdle = hasExplicitToolIdle
    ? Math.floor(opts.toolIdleTimeoutMs!)
    : hasExplicitIdle && idleTimeoutMs < 30_000
      ? Math.max(idleTimeoutMs * 3, idleTimeoutMs + 150)
      : Math.max(
          idleTimeoutMs,
          parsePositiveEnvMs("AGY_TOOL_IDLE_TIMEOUT_MS", DEFAULT_TOOL_IDLE_TIMEOUT_MS),
        );
  return {
    idleTimeoutMs,
    toolIdleTimeoutMs: Math.min(maxTimeoutMs, rawToolIdle),
    maxTimeoutMs,
  };
}

export const AGY_CLI_PRESET_MODELS = AGY_PLUGIN_PRESET_MODELS;

// Backward-compatible alias
export const GEMINI_CLI_PRESET_MODELS = AGY_CLI_PRESET_MODELS;

export function findAgyCliBinary(): string {
  if (process.env.AGY_CLI_BIN && fs.existsSync(process.env.AGY_CLI_BIN)) {
    return process.env.AGY_CLI_BIN;
  }
  if (process.platform === "win32") {
    const pathDirs = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "agy", "bin") : "",
      ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
      process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Antigravity") : "",
      path.join(os.homedir(), ".local", "bin"),
    ].filter(Boolean);
    const exts = [".exe", ".cmd", ".bat", ".com"];
    for (const dir of pathDirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, `agy${ext}`);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // continue
        }
      }
    }
    return "agy.cmd";
  }
  const candidates = [
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "agy";
}

const AGY_MODELS_CACHE_TTL_MS = 15 * 60_000;
const AGY_MODELS_RETRY_DELAY_MS = 30_000;

export interface AgyDiscoveredModel {
  id: string;
  displayName?: string;
}

interface AgyModelDiscoveryResult {
  models: AgyDiscoveredModel[];
  stale: boolean;
}

interface AgyModelDiscoveryOptions {
  force?: boolean;
  timeoutMs?: number;
}

let cachedAgyModels: AgyModelDiscoveryResult = { models: [], stale: false };
let agyModelsLastSuccessAt = 0;
let agyModelsLastAttemptAt = 0;
let agyModelsInFlight: Promise<AgyModelDiscoveryResult> | undefined;

function validateAgyModel(id: unknown, displayName: unknown): AgyDiscoveredModel | undefined {
  if (typeof id !== "string" || id.length > 128 || /[^a-z0-9._/:-]/i.test(id) || !/[a-z0-9]/i.test(id)) return;
  if (typeof displayName === "string" && displayName.length <= 100 && !/[^\p{L}\p{N}\p{M}_ .+:/()-]/u.test(displayName)
    && !/(?:sk-|bearer |token[: ])/i.test(displayName) && displayName.trim()) {
    return { id, displayName: displayName.trim() };
  }
  return { id };
}

export function parseAgyModelsTsv(stdout: string): AgyDiscoveredModel[] {
  const models = new Map<string, AgyDiscoveredModel>();
  for (const line of stripVTControlCharacters(stdout).split(/\r\n?|\n/)) {
    const columns = line.includes("\t") ? line.split("\t") : line.split(/ {2,}/);
    if (columns.length !== 2) continue;
    const model = validateAgyModel(columns[0], columns[1]);
    if (model && !models.has(model.id)) models.set(model.id, model);
  }
  return [...models.values()];
}

export function parseAgyModelsOutput(stdout: string): string[] {
  return parseAgyModelsTsv(stdout).map(({ id }) => id);
}

async function readAgyModelsSnapshot(file: string): Promise<AgyDiscoveredModel[]> {
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const handle = await fs.promises.open(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
    let snapshot: { updatedAt?: unknown; models?: unknown };
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return [];
      snapshot = JSON.parse(await handle.readFile("utf8"));
    } finally {
      await handle.close();
    }
    if (typeof snapshot?.updatedAt !== "string" || !Number.isFinite(Date.parse(snapshot.updatedAt))
      || new Date(snapshot.updatedAt).toISOString() !== snapshot.updatedAt || !Array.isArray(snapshot.models)) return [];
    const models = new Map<string, AgyDiscoveredModel>();
    for (const row of snapshot.models) {
      const model = validateAgyModel(row?.id, row?.displayName);
      if (!model) return [];
      if (!models.has(model.id)) models.set(model.id, model);
    }
    return [...models.values()];
  } catch {
    return [];
  }
}

async function writeAgyModelsSnapshot(file: string, models: AgyDiscoveredModel[], updatedAt: number): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.promises.open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({ updatedAt: new Date(updatedAt).toISOString(), models }));
    } finally {
      await handle.close();
    }
    await fs.promises.rename(temp, file);
  } catch (error) {
    await fs.promises.unlink(temp).catch(() => {});
    throw error;
  }
}

async function queryAgyModels(timeoutMs = 12_000): Promise<AgyDiscoveredModel[]> {
  const launch = resolvePlatformSpawn(findAgyCliBinary(), ["models"]);
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(launch.command, launch.args, {
      timeout: Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2 ** 31 - 1 ? timeoutMs : 12_000,
      killSignal: "SIGKILL",
      maxBuffer: 512 * 1024,
      shell: launch.shell,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: "1" },
    }, (error, output) => {
      if (error) reject(error);
      else resolve(output);
    });
  });
  return parseAgyModelsTsv(stdout);
}

export function discoverAgyModelsWithStatus(options: AgyModelDiscoveryOptions = {}): Promise<AgyModelDiscoveryResult> {
  if (agyModelsInFlight) return agyModelsInFlight;
  if (!options.force && !cachedAgyModels.stale && cachedAgyModels.models.length
    && Date.now() - agyModelsLastSuccessAt < AGY_MODELS_CACHE_TTL_MS) return Promise.resolve(cachedAgyModels);

  const file = path.join(os.homedir(), ".tedcub", "cache", "agy-models-snapshot.json");
  agyModelsInFlight = queryAgyModels(options.timeoutMs).catch(() => []).then(async (models) => {
    if (models.length) {
      agyModelsLastSuccessAt = Date.now();
      cachedAgyModels = { models, stale: false };
      await writeAgyModelsSnapshot(file, models, agyModelsLastSuccessAt).catch(() => {});
    } else {
      const fallback = cachedAgyModels.models.length ? cachedAgyModels.models : await readAgyModelsSnapshot(file);
      cachedAgyModels = { models: fallback, stale: fallback.length > 0 };
    }
    return cachedAgyModels;
  }).finally(() => {
    agyModelsLastAttemptAt = Date.now();
    agyModelsInFlight = undefined;
  });
  return agyModelsInFlight;
}

export async function discoverAgyModels(options?: AgyModelDiscoveryOptions): Promise<AgyDiscoveredModel[]> {
  return (await discoverAgyModelsWithStatus(options)).models;
}

export function canPrewarmAgyModels(): boolean {
  // Custom CLI test stubs must only run on explicit discovery requests.
  const override = process.env.AGY_CLI_BIN;
  return !override || /^agy(?:\.exe|\.cmd|\.bat|\.com)?$/i.test(path.basename(override));
}

export function getDiscoveredAgyModels(): string[] {
  if (!agyModelsInFlight && Date.now() - agyModelsLastAttemptAt >= AGY_MODELS_RETRY_DELAY_MS && canPrewarmAgyModels()) {
    void discoverAgyModelsWithStatus().catch(() => {});
  }
  return cachedAgyModels.models.map(({ id }) => id);
}

export function getAgyCliModels(): string[] {
  const models = getDiscoveredAgyModels();
  return models.length ? models : AGY_CLI_PRESET_MODELS;
}

export function formatToolTitle(toolName: string, detail?: string): string {
  const normalized = toolName.trim();
  const detailLower = (detail || "").toLowerCase();

  if (
    (normalized === "run_command" || normalized === "bash" || normalized === "command_execution") &&
    detailLower
  ) {
    if (
      /\b(?:vitest|jest|pytest|mocha|ava|playwright|cypress)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::\S+)?\b|\bcargo\s+test\b|\bgo\s+test\b|test:resilience|test:clis|verify-[a-z0-9-]+/.test(
        detailLower,
      )
    ) {
      return "运行测试校验";
    }
    if (
      /\btsc\b|typecheck|\b(?:eslint|prettier|biome)\b|\b(?:vite|esbuild)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?::\S+)?\b|build:web|build:server/.test(
        detailLower,
      )
    ) {
      return "类型检查与构建";
    }
    if (/\bsleep\s+\d+(?:\.\d+)?/.test(detailLower)) {
      return "定时等待";
    }
  }

  if (/tedcub_schedule/.test(normalized.toLowerCase()) && /self_check|后台复查/.test(detailLower)) {
    return "自定后台复查";
  }

  if (normalized === "call_mcp_tool" && detailLower) {
    if (/self_check|后台复查/.test(detailLower)) return "自定后台复查";
    if (/tedcub_schedule|\bschedule\b/.test(detailLower)) return "定时提醒与执行";
    if (/tedcub_search_chat|tedcub_query_chat|tedcub_get_hot/.test(detailLower)) return "检索本地记忆";
    if (/tedcub_update_sop|tedcub_register_asset|tedcub_append_trail|tedcub_sop_|sop_/.test(detailLower)) {
      return "维护 SOP 状态";
    }
    if (/agentlimb|cua-driver|browser_|read_page|navigate|computer|click/.test(detailLower)) {
      return "操控浏览器/界面";
    }
  }

  const map: Record<string, string> = {
    run_command: "执行终端命令",
    bash: "执行终端命令",
    execute: "执行操作",
    command_execution: "执行命令",
    view_file: "读取文件",
    read_file: "读取文件",
    read: "读取文件",
    write_to_file: "写入文件",
    write_file: "写入文件",
    replace_file_content: "修改文件",
    multi_replace_file_content: "批量修改文件",
    edit_file: "修改文件",
    edit: "修改文件",
    file_change: "修改文件",
    grep_search: "检索文本",
    find_by_name: "查找文件",
    list_dir: "查看目录",
    search_web: "联网检索",
    read_url_content: "读取网页",
    call_mcp_tool: "调用 MCP 工具",
    schedule: "定时等待",
    tedcub_schedule: "定时提醒与执行",
    search_chat_history: "检索历史对话",
    query_chat_dataset: "查询本地记忆库",
    get_hot_context: "读取热点上下文",
    sop_hub_search: "检索 SOP 中枢",
    sop_hub_read_node: "读取 SOP 节点",
    sop_validate_graph: "校验 SOP 图谱",
    sop_backprop: "沉淀 SOP 经验",
    update_sop_state: "更新 SOP 状态",
    register_logical_asset: "登记关联资产",
    append_trail: "记录避坑痕量",
    run_channel_action: "执行通道动作",
    tedcub_ios_sim_device: "管理 iOS 模拟器",
    tedcub_ios_sim_control: "操控 iOS 模拟器",
    tedcub_ios_sim_screenshot: "截取模拟器画面",
  };
  return map[normalized] || `调用工具 ${normalized}`;
}

function formatToolDetail(toolName: string, toolInfo?: Record<string, any>): string | undefined {
  const params = toolInfo?.parameters;
  if (!params || typeof params !== "object") return undefined;

  const cmd = params.CommandLine || params.command || params.cmd;
  if (typeof cmd === "string" && cmd.trim()) {
    return cmd.trim().slice(0, 140);
  }
  const filePath = params.AbsolutePath || params.Path || params.TargetFile || params.DirectoryPath || params.SearchPath;
  if (typeof filePath === "string" && filePath.trim()) {
    const parts = filePath.split(/[\\/]/).filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : filePath;
  }
  const query = params.Query || params.query || params.Pattern || params.url || params.Url;
  if (typeof query === "string" && query.trim()) {
    return query.trim().slice(0, 120);
  }
  const mcpTool = params.ToolName || params.ServerName;
  if (typeof mcpTool === "string" && mcpTool.trim()) {
    return `${params.ServerName ? `${params.ServerName}:` : ""}${params.ToolName || ""}`;
  }
  const keys = Object.keys(params);
  if (keys.length === 0) return undefined;
  return `${toolName}(${keys.slice(0, 3).join(", ")})`;
}

function truncatePreview(text: unknown, maxLen = 420): string | undefined {
  if (text == null) return undefined;
  let resolved: string | undefined;
  if (typeof text === "string") {
    resolved = text;
  } else if (Array.isArray(text)) {
    resolved = text
      .map((item) =>
        typeof item === "string"
          ? item
          : item && typeof item === "object"
            ? String((item as any).text || (item as any).message || (item as any).error || "")
            : "",
      )
      .filter(Boolean)
      .join("\n");
  } else if (typeof text === "object") {
    const obj = text as Record<string, unknown>;
    const candidate = obj.error ?? obj.message ?? obj.reason ?? obj.text ?? obj.output;
    if (typeof candidate === "string" && candidate.trim()) {
      resolved = candidate;
    } else if (candidate && typeof candidate === "object" && typeof (candidate as any).message === "string") {
      resolved = (candidate as any).message;
    } else {
      try {
        resolved = JSON.stringify(obj);
      } catch {
        resolved = undefined;
      }
    }
  }
  if (!resolved) return undefined;
  const clean = resolved.replace(/\r\n/g, "\n").trim();
  if (!clean || clean === "{}") return undefined;
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}\n…` : clean;
}

/**
 * Distinguishes normal read/search probe misses (e.g. checking whether an optional file exists
 * or searching with zero matches) from real tool failures so timelines don't cry false errors.
 */
export function isBenignToolProbeMiss(toolName: string, outputPreview?: string): boolean {
  if (!outputPreview) return false;
  const normalizedTool = toolName.toLowerCase();
  if (/^(?:read_file|view_file|read|list_dir)$/.test(normalizedTool)) {
    return /(?:file does not exist|no such file|enoent|does not exist|not found|is a directory|must be an absolute path|invalid line range)/i.test(
      outputPreview,
    );
  }
  if (/^(?:edit_file|replace_file_content|multi_replace_file_content)$/.test(normalizedTool)) {
    // Recoverable edit target mismatch where the agent immediately re-reads and reapplies cleanly
    return /(?:target content not found|no edits were applied)/i.test(outputPreview);
  }
  if (/^(?:find_by_name|grep_search|find|rg|grep)$/.test(normalizedTool)) {
    return /(?:no matches|0 matches|no files found|not found)/i.test(outputPreview);
  }
  if (
    /^(?:call_mcp_tool|tabs_context|ping|computer)$/.test(normalizedTool) ||
    normalizedTool.includes("tabs_context") ||
    normalizedTool.includes("agentlimb")
  ) {
    // Browser profile discovery miss that immediately returns the list of connected authorized browsers
    return /connected authorized browsers:/i.test(outputPreview);
  }
  return false;
}

function tailWindow(text: string, maxLen = 2400): string {
  const clean = text.replace(/\r\n/g, "\n");
  if (clean.length <= maxLen) return clean;
  return `…${clean.slice(-maxLen)}`;
}

function extractLatestLine(text: string, maxLen = 120): string | undefined {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const last = lines[lines.length - 1];
  return last.length > maxLen ? `${last.slice(0, maxLen)}…` : last;
}

function extractThinkingChunk(su: Record<string, any>): { delta?: string; full?: string } {
  const delta =
    typeof su.text_delta === "string" && su.text_delta
      ? su.text_delta
      : typeof su.thinking_delta === "string" && su.thinking_delta
        ? su.thinking_delta
        : undefined;
  const full =
    typeof su.thinking === "string" && su.thinking
      ? su.thinking
      : typeof su.thought === "string" && su.thought
        ? su.thought
        : typeof su.text === "string" && su.text
          ? su.text
          : typeof su.summary === "string" && su.summary
            ? su.summary
            : undefined;
  return { delta, full };
}

/**
 * Runs local Antigravity CLI (`agy`).
 * Defaults to warm ACP JSON-RPC (`agy acp`) so live `agent_thought_chunk` reasoning
 * streams in real time with ~18ms session startup, and falls back to headless NDJSON
 * (`--output-format stream-json`) when requested or when running custom mock binaries.
 */
export async function runAgyCliTurn(opts: AgyCliRunOptions): Promise<AgyCliRunResult> {
  const bin = findAgyCliBinary();
  const isCustomTestBin = Boolean(process.env.AGY_CLI_BIN) && path.basename(bin) !== "agy";
  const envTransport = process.env.CHAT_SOP_AGY_TRANSPORT?.trim();
  const resolvedTransport =
    opts.transport ||
    (envTransport === "stream-json" || envTransport === "acp"
      ? envTransport
      : isCustomTestBin
        ? "stream-json"
        : "acp");

  if (resolvedTransport === "acp") {
    const outcome = await runAgyAcpTurn(bin, opts);
    if (!outcome.fallbackRecommended) {
      return outcome.result;
    }
  }

  const startedAt = Date.now();
  const resumed = Boolean(opts.existingSessionId);

  const args: string[] = [
    "--model",
    opts.model || "gemini-4-hydrogen-high",
    "--disable-slash-commands",
    "--output-format",
    "stream-json",
  ];

  if (opts.effort) {
    args.push("--effort", opts.effort);
  }

  if (resumed && opts.existingSessionId) {
    args.push("--resume", opts.existingSessionId);
  }

  args.push("-p", opts.prompt);

  opts.onStatus?.(
    resumed
      ? `复用本段会话 (${opts.existingSessionId!.slice(0, 8)})…`
      : `开启全新会话 (${opts.model || "gemini-4-hydrogen-high"})…`,
  );

  if (opts.signal?.aborted) {
    return {
      ok: false,
      aborted: true,
      text: "",
      sessionId: opts.existingSessionId || "",
      resumed,
      ttftMs: null,
      durationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      steps: [],
      error: "用户已停止生成",
    };
  }

  return await new Promise<AgyCliRunResult>((resolve) => {
    let stdoutBuf = "";
    let stderrText = "";
    let fullText = "";
    let ttftMs: number | null = null;
    let conversationId = opts.existingSessionId || "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    const usageTracker = createAgyUsageTracker();
    let settled = false;
    let abortedByUser = false;
    let timedOut = false;
    let timeoutReason: "idle" | "max_wall_clock" | undefined;
    let forceKillTimer: NodeJS.Timeout | null = null;
    let idleTimer: NodeJS.Timeout | null = null;
    let maxWallTimer: NodeJS.Timeout | null = null;
    const { idleTimeoutMs, maxTimeoutMs } = resolveTurnTimeouts(opts);

    const stepsMap = new Map<string, ExecutionStep>();
    const stepStartTimes = new Map<string, number>();
    const thinkingBuffers = new Map<string, string>();
    let lastPlanSig = "";
    let lastPromptSig = "";
    let capturedInteractivePrompt: InteractivePromptPayload | undefined;

    const upsertStep = (step: ExecutionStep) => {
      stepsMap.set(step.id, step);
      opts.onStep?.(step);
    };

    const detached = process.platform !== "win32";
    const launch = resolvePlatformSpawn(bin, args);
    const child = spawn(launch.command, launch.args, {
      cwd: opts.cwd || os.homedir(),
      detached,
      shell: launch.shell,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NO_COLOR: "1",
      },
    });
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    let cancelKillEscalation: (() => void) | null = null;
    const terminateChildTree = (graceMs = 1500) => {
      cancelKillEscalation?.();
      if (child.pid) {
        const res = killProcessTree(child.pid, { graceMs, detached });
        cancelKillEscalation = res.cancelEscalation;
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    };

    const guardReg = processGuard.register({
      roomId: opts.roomId || "__anonymous__",
      kind: "cli-child",
      pid: child.pid,
      pgid: detached ? child.pid : undefined,
      detail: `${path.basename(bin)} stream-json`,
      terminate: (_reason, force) => {
        if (settled) return;
        abortedByUser = true;
        terminateChildTree(force ? 200 : 1500);
      },
    });

    const triggerTimeout = (reason: "idle" | "max_wall_clock") => {
      if (settled || timedOut || abortedByUser) return;
      timedOut = true;
      timeoutReason = reason;
      const secs = Math.round((reason === "idle" ? idleTimeoutMs : maxTimeoutMs) / 1000);
      opts.onStatus?.(
        reason === "idle"
          ? `执行无响应超时 (连续 ${secs}s 无进展)，正在中止…`
          : `任务达到单轮最长执行上限 (${secs}s)，正在中止…`,
      );
      terminateChildTree(1500);
    };

    const resetIdleTimer = () => {
      if (settled || timedOut || abortedByUser) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => triggerTimeout("idle"), idleTimeoutMs);
    };

    resetIdleTimer();
    maxWallTimer = setTimeout(() => triggerTimeout("max_wall_clock"), maxTimeoutMs);

    const finalizeSteps = (isOk: boolean): ExecutionStep[] => {
      const finalSteps: ExecutionStep[] = [];
      for (const [k, s] of stepsMap.entries()) {
        if (s.state === "active") {
          const isThinkingStep = s.kind === "thinking";
          const closedStep: ExecutionStep = {
            ...s,
            state: isOk || abortedByUser || isThinkingStep ? "done" : "error",
            detail: abortedByUser ? `${s.detail ? `${s.detail} · ` : ""}已停止` : s.detail,
            durationMs: s.durationMs ?? Date.now() - (stepStartTimes.get(k) || startedAt),
          };
          upsertStep(closedStep);
          finalSteps.push(closedStep);
        } else {
          finalSteps.push(s);
        }
      }
      return finalSteps;
    };

    const cleanup = () => {
      guardReg.unregister();
      cancelKillEscalation?.();
      cancelKillEscalation = null;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (maxWallTimer) {
        clearTimeout(maxWallTimer);
        maxWallTimer = null;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      if (opts.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      abortedByUser = true;
      opts.onStatus?.("正在停止执行…");
      const reasonStr = String((opts.signal as { reason?: unknown } | undefined)?.reason || "");
      const isForced = /room_|whitelist|shutdown|deleted|cleared|archived/i.test(reasonStr);
      terminateChildTree(isForced ? 250 : 1500);
    };

    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const closeTransientThinkingSteps = () => {
      for (const transientId of ["agy_thinking_init", "agy_next_plan"]) {
        const s = stepsMap.get(transientId);
        if (s && s.state === "active") {
          upsertStep({
            ...s,
            state: "done",
            durationMs: Date.now() - (stepStartTimes.get(transientId) || startedAt),
          });
        }
      }
    };

    const emitDelta = (chunk: string) => {
      if (!chunk) return;
      if (ttftMs === null) ttftMs = Date.now() - startedAt;
      fullText += chunk;
      opts.onDelta?.(chunk);
    };

    const handleJsonLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;

      try {
        const obj = JSON.parse(trimmed) as Record<string, any>;

        if (typeof obj.conversation_id === "string" && obj.conversation_id) {
          conversationId = obj.conversation_id;
        }

        if (obj.event === "init") {
          const initStepId = "agy_thinking_init";
          stepStartTimes.set(initStepId, Date.now());
          upsertStep({
            id: initStepId,
            kind: "thinking",
            title: "模型思考与规划",
            detail: `${opts.model || "gemini-4-hydrogen-high"}${resumed ? " · 续接本段缓存" : " · 新会话"}`,
            state: "active",
          });
          return;
        }

        if (obj.event === "step_update" && obj.step_update) {
          const su = obj.step_update as Record<string, any>;
          if (typeof su.conversation_id === "string" && su.conversation_id) {
            conversationId = su.conversation_id;
          }
          if (su.usage) {
            const observed = usageTracker.observe(su.usage);
            inputTokens = observed.inputTokens;
            outputTokens = observed.outputTokens;
            cacheReadTokens = observed.cacheReadTokens;
          }

          const stepIndex = su.step_index ?? "x";
          const stepType = String(su.step_type || "");
          const rawState = String(su.state || "").toUpperCase();
          const durationMs =
            typeof su.duration_seconds === "number"
              ? Math.max(1, Math.round(su.duration_seconds * 1000))
              : undefined;

          if (stepType === "tool") {
            const toolName = String(su.tool_name || su.tool_info?.name || "tool");
            if (isPlanToolName(toolName)) {
              const parsed = normalizePlanPayload(su.tool_info?.parameters || su.tool_info || su);
              if (parsed && parsed.length > 0) {
                const sig = planSignature(parsed);
                if (sig !== lastPlanSig) {
                  lastPlanSig = sig;
                  opts.onPlanUpdate?.(parsed);
                }
              }
              return;
            }
            if (isInteractivePromptToolName(toolName)) {
              const parsedPrompt = normalizeInteractivePromptPayload(
                su.tool_info?.parameters || su.tool_info || su,
                "agy-acp",
              );
              if (parsedPrompt) {
                const sig = interactivePromptSignature(parsedPrompt);
                if (sig !== lastPromptSig) {
                  lastPromptSig = sig;
                  capturedInteractivePrompt = parsedPrompt;
                  opts.onInteractivePrompt?.(parsedPrompt);
                }
              }
              return;
            }
            // Complete any active thinking placeholder once a tool starts
            closeTransientThinkingSteps();

            const stepId = `agy_tool_${stepIndex}`;
            const detail = formatToolDetail(toolName, su.tool_info);
            const title = formatToolTitle(toolName, detail);

            if (rawState === "ACTIVE" || rawState === "RUNNING" || rawState === "PENDING") {
              if (!stepStartTimes.has(stepId)) {
                stepStartTimes.set(stepId, Date.now());
              }
              upsertStep({
                id: stepId,
                kind: "tool",
                title,
                detail: detail || toolName,
                state: "active",
              });
              opts.onStatus?.(`${title}${detail ? `：${detail}` : ""}…`);
            } else {
              const started = stepStartTimes.get(stepId);
              const computedMs = durationMs ?? (started ? Date.now() - started : undefined);
              const rawOutput = su.tool_info?.output ?? su.output ?? su.error;
              const preview = truncatePreview(rawOutput);
              const rawErr =
                rawState === "ERROR" ||
                rawState === "FAILED" ||
                (typeof rawOutput === "string" && /Command exited with code [1-9]/.test(rawOutput));
              const isErr = rawErr && !isBenignToolProbeMiss(toolName, preview);

              upsertStep({
                id: stepId,
                kind: "tool",
                title,
                detail: detail || toolName,
                outputPreview: preview,
                state: isErr ? "error" : "done",
                durationMs: computedMs,
              });

              // Immediately surface a live planning step so the waterfall stays visibly active
              // while the model processes the tool result before emitting its next action/answer.
              const nextPlanId = "agy_next_plan";
              stepStartTimes.set(nextPlanId, Date.now());
              upsertStep({
                id: nextPlanId,
                kind: "thinking",
                title: isErr ? "处理工具报错并调整路径" : "消化工具结果并规划下一步",
                detail: detail ? `基于「${detail.slice(0, 60)}」继续推理` : "分析返回结果…",
                state: "active",
              });
            }
          } else if (stepType === "thinking") {
            closeTransientThinkingSteps();
            const stepId = `agy_think_${stepIndex}`;
            const { delta, full } = extractThinkingChunk(su);
            const prevBuf = thinkingBuffers.get(stepId) || "";
            let nextBuf = prevBuf;
            if (delta) {
              nextBuf = tailWindow(prevBuf + delta, 2400);
            } else if (full && full.length >= prevBuf.length) {
              nextBuf = tailWindow(full, 2400);
            }
            if (nextBuf) {
              thinkingBuffers.set(stepId, nextBuf);
            }
            const latestLine = nextBuf ? extractLatestLine(nextBuf) : undefined;
            const preview = nextBuf.trim() || undefined;

            if (rawState === "ACTIVE" || rawState === "RUNNING") {
              if (!stepStartTimes.has(stepId)) {
                stepStartTimes.set(stepId, Date.now());
              }
              upsertStep({
                id: stepId,
                kind: "thinking",
                title: "深度推理中",
                detail: latestLine,
                outputPreview: preview,
                state: "active",
              });
            } else {
              const started = stepStartTimes.get(stepId);
              upsertStep({
                id: stepId,
                kind: "thinking",
                title: "推理过程",
                detail: latestLine,
                outputPreview: preview,
                state: "done",
                durationMs: durationMs ?? (started ? Date.now() - started : undefined),
              });
            }
          } else if (stepType === "agent_response") {
            const initThinking = stepsMap.get("agy_thinking_init");
            const nextPlan = stepsMap.get("agy_next_plan");
            if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
              closeTransientThinkingSteps();
              emitDelta(su.text_delta);
            } else if (rawState === "DONE" && su.usage?.thinking_tokens) {
              // Intermediate planning turn before tool execution
              const planId = `agy_plan_${stepIndex}`;
              if (initThinking && initThinking.state === "active") {
                upsertStep({
                  ...initThinking,
                  state: "done",
                  detail: `思考 ${su.usage.thinking_tokens} tokens`,
                  durationMs: durationMs ?? Date.now() - (stepStartTimes.get("agy_thinking_init") || startedAt),
                });
              } else if (nextPlan && nextPlan.state === "active") {
                upsertStep({
                  ...nextPlan,
                  state: "done",
                  detail: `思考 ${su.usage.thinking_tokens} tokens`,
                  durationMs: durationMs ?? Date.now() - (stepStartTimes.get("agy_next_plan") || startedAt),
                });
              } else {
                upsertStep({
                  id: planId,
                  kind: "thinking",
                  title: "分析与决策",
                  detail: `思考 ${su.usage.thinking_tokens} tokens`,
                  state: "done",
                  durationMs,
                });
              }
            }
          } else if (stepType && stepType !== "user_input" && rawState === "ACTIVE") {
            opts.onStatus?.(`执行步骤：${stepType}…`);
          }
        } else if (obj.event === "result" && obj.result) {
          const r = obj.result as Record<string, any>;
          if (typeof r.conversation_id === "string" && r.conversation_id) {
            conversationId = r.conversation_id;
          }
          if (typeof r.response === "string" && !fullText.trim()) {
            emitDelta(r.response);
          }
          if (r.usage) {
            const observed = usageTracker.observe(r.usage);
            inputTokens = observed.inputTokens || inputTokens;
            outputTokens = observed.outputTokens || outputTokens;
            cacheReadTokens = observed.cacheReadTokens || cacheReadTokens;
          }
          if (r.status && r.status !== "SUCCESS" && r.error) {
            stderrText += `\n${String(r.error)}`;
          }
          // Close any lingering active thinking step
          for (const [k, s] of stepsMap.entries()) {
            if (s.state === "active") {
              upsertStep({
                ...s,
                state: "done",
                durationMs: Date.now() - (stepStartTimes.get(k) || startedAt),
              });
            }
          }
        } else if (obj.event === "error") {
          stderrText += `\n${String(obj.error || obj.message || JSON.stringify(obj))}`;
        }
      } catch {
        // ignore non-JSON line
      }
    };

    child.stdout.on("data", (buf: Buffer) => {
      stdoutBuf += buf.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() || "";
      for (const line of lines) {
        if (line.trim()) resetIdleTimer();
        handleJsonLine(line);
      }
    });

    child.stderr.on("data", (buf: Buffer) => {
      stderrText += buf.toString("utf8");
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: false,
        aborted: abortedByUser || undefined,
        text: fullText.trim(),
        sessionId: conversationId,
        resumed,
        ttftMs,
        durationMs: Date.now() - startedAt,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        steps: finalizeSteps(false),
        error: abortedByUser ? "用户已停止生成" : `无法启动 agy CLI (${bin}): ${err.message}`,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!abortedByUser && stdoutBuf.trim()) handleJsonLine(stdoutBuf);

      const durationMs = Date.now() - startedAt;
      const finalSteps = finalizeSteps(!abortedByUser && code === 0);
      const completedTools = finalSteps.filter((s) => s.kind === "tool" && s.state === "done").length;
      const { turnUsage, lastStepUsage } = usageTracker.finalize(completedTools);

      if (abortedByUser) {
        resolve({
          ok: false,
          aborted: true,
          text: fullText.trim(),
          sessionId: conversationId,
          resumed,
          ttftMs,
          durationMs,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          lastStepUsage,
          turnUsage,
          steps: finalSteps,
          error: "用户已停止生成",
        });
        return;
      }

      if (timedOut) {
        const reason = timeoutReason || "idle";
        const secs = Math.round((reason === "idle" ? idleTimeoutMs : maxTimeoutMs) / 1000);
        resolve({
          ok: false,
          timedOut: true,
          timeoutReason: reason,
          text: fullText.trim(),
          sessionId: conversationId,
          resumed,
          ttftMs,
          durationMs,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          lastStepUsage,
          turnUsage,
          steps: finalSteps,
          error:
            reason === "idle"
              ? `执行超时（连续 ${secs}s 无进展），已自动中止`
              : `执行超时（达到单轮最长上限 ${secs}s），建议拆分任务继续推进`,
        });
        return;
      }

      if (code !== 0 && !fullText.trim()) {
        const cleanErr = stderrText.trim().slice(-400) || `agy CLI 退出码 ${code}`;
        resolve({
          ok: false,
          text: "",
          sessionId: conversationId,
          resumed,
          ttftMs,
          durationMs,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          lastStepUsage,
          turnUsage,
          steps: finalSteps,
          error: cleanErr,
        });
        return;
      }

      const effectiveText =
        fullText.trim() ||
        (capturedInteractivePrompt
          ? formatInteractivePromptFallbackText(capturedInteractivePrompt, opts.locale)
          : "");

      resolve({
        ok: true,
        text: effectiveText,
        sessionId: conversationId,
        resumed,
        ttftMs,
        durationMs,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        lastStepUsage,
        turnUsage,
        steps: finalSteps,
        ...(capturedInteractivePrompt ? { interactivePrompt: capturedInteractivePrompt } : {}),
      });
    });
  });
}

// Keep alias export
export const runGeminiCliTurn = runAgyCliTurn;
