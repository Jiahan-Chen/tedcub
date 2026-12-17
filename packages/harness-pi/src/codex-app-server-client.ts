import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExecutionStep, StepTokenUsage, ThinkingEffort } from "@chat-sop/sop-kernel";
import type {
  AcpMcpServerConfig,
  AgyCliRunOptions,
  AgyCliRunResult,
  RawAgyToolCallEvent,
} from "./gemini-cli.js";

type JsonRpcId = number;

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveTurnHandlers {
  threadId: string;
  turnId: string | null;
  onNotification: (method: string, params: Record<string, unknown>) => void;
  onServerRequest: (
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  onProcessClosed: (err: Error) => void;
}

function readTokenUsage(raw: unknown): StepTokenUsage | undefined {
  const value = raw as { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number } | undefined;
  const input = value?.inputTokens;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) return undefined;
  const cache = value?.cachedInputTokens ?? 0;
  const output = value?.outputTokens ?? 0;
  if (!Number.isSafeInteger(cache) || cache < 0 || cache > input || !Number.isSafeInteger(output) || output < 0) {
    return undefined;
  }
  return { freshInputTokens: input - cache, cacheReadTokens: cache, outputTokens: output };
}

function subtractUsage(total: StepTokenUsage, baseline: StepTokenUsage): StepTokenUsage | undefined {
  const freshInputTokens = total.freshInputTokens - baseline.freshInputTokens;
  const cacheReadTokens = total.cacheReadTokens - baseline.cacheReadTokens;
  const outputTokens = total.outputTokens - baseline.outputTokens;
  if (freshInputTokens < 0 || cacheReadTokens < 0 || outputTokens < 0) return undefined;
  return { freshInputTokens, cacheReadTokens, outputTokens };
}

type CodexAuthPreset = AgyCliRunOptions["authPreset"];

const CODEX_MCP_APPROVAL_POLICY = {
  granular: { mcp_elicitations: true, rules: false, sandbox_approval: false },
} as const;

export function mapAuthPresetToCodexAppServer(authPreset?: CodexAuthPreset): {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "on-request" | typeof CODEX_MCP_APPROVAL_POLICY;
} {
  if (authPreset === "readonly") {
    return { sandbox: "read-only", approvalPolicy: "on-request" };
  }
  if (authPreset === "full-auto") {
    return { sandbox: "danger-full-access", approvalPolicy: CODEX_MCP_APPROVAL_POLICY };
  }
  if (authPreset === "workspace") {
    return { sandbox: "workspace-write", approvalPolicy: CODEX_MCP_APPROVAL_POLICY };
  }
  return { sandbox: "workspace-write", approvalPolicy: "on-request" };
}

export const TEDCUB_CODEX_MCP_SERVER = "tedcub-memory";

const CODEX_READONLY_MCP_TOOLS = [
  "tedcub_workflow_submit_review",
  "tedcub_query_chat_dataset",
  "tedcub_search_chat_history",
  "tedcub_get_hot_context",
];

const CODEX_WRITE_MCP_TOOLS = [
  "tedcub_workflow",
  "tedcub_register_asset",
  "tedcub_update_sop_state",
  "tedcub_append_trail",
  "tedcub_sop_update_run",
];

export function codexTedcubMcpApprovalTools(authPreset?: CodexAuthPreset, readOnlyWorkflow?: boolean): string[] {
  return authPreset === "workspace" || authPreset === "full-auto"
    ? [...CODEX_READONLY_MCP_TOOLS, ...CODEX_WRITE_MCP_TOOLS]
    : readOnlyWorkflow ? [...CODEX_READONLY_MCP_TOOLS, "tedcub_workflow"] : CODEX_READONLY_MCP_TOOLS;
}

function extractCodexMcpElicitationToolName(params: Record<string, unknown>): string {
  const meta =
    params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : null;
  for (const candidate of [
    params.toolName,
    params.tool,
    meta?.tool_name,
    meta?.toolName,
    meta?.tool,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  const message = typeof params.message === "string" ? params.message : "";
  const approval = /^Allow the tedcub-memory MCP server to run tool "(tedcub_[a-z0-9_]+)"\?$/.exec(message);
  const legacyApproval = /^Allow tool (tedcub_[a-z0-9_]+)\?$/.exec(message);
  return approval?.[1] ?? legacyApproval?.[1] ?? "";
}

/**
 * Resolves Codex app-server bidirectional requests other than commandExecution/fileChange.
 * Only preauthorizes the Tedcub bridge tools for the current preset.
 */
export function resolveCodexNonExecServerRequest(
  method: string,
  params: Record<string, unknown>,
  authPreset?: CodexAuthPreset,
  readOnlyWorkflow?: boolean,
): Record<string, unknown> {
  if (method === "mcpServer/elicitation/request") {
    if (params.mode !== undefined && params.mode !== "form") return { action: "decline" };
    const toolName = extractCodexMcpElicitationToolName(params);
    if (
      params.serverName === TEDCUB_CODEX_MCP_SERVER &&
      codexTedcubMcpApprovalTools(authPreset, readOnlyWorkflow).includes(toolName)
    ) {
      return { action: "accept", content: {} };
    }
    return { action: "decline" };
  }
  return { decision: "decline" };
}

export function buildCodexMcpConfigMap(
  servers?: AcpMcpServerConfig[],
): Record<string, unknown> | undefined {
  if (!servers || servers.length === 0) return undefined;
  const mcpServers: Record<string, unknown> = {};
  for (const srv of servers) {
    const key = srv.name.replace(/[^A-Za-z0-9_-]/g, "_") || "mcp";
    if (srv.type === "http") {
      const headers: Record<string, string> = {};
      for (const h of srv.headers || []) {
        if (h.name && h.value) headers[h.name] = h.value;
      }
      mcpServers[key] = {
        url: srv.url,
        ...(Object.keys(headers).length > 0 ? { http_headers: headers } : {}),
      };
    } else if (srv.type === "stdio") {
      const env: Record<string, string> = {};
      for (const e of srv.env || []) {
        if (e.name) env[e.name] = e.value;
      }
      mcpServers[key] = {
        command: srv.command,
        args: srv.args || [],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
  }
  return Object.keys(mcpServers).length > 0 ? { mcp_servers: mcpServers } : undefined;
}

export function buildCodexAppServerThreadParams(input: {
  model?: string;
  cwd: string;
  authPreset?: "readonly" | "workspace" | "full-auto";
  mcpServers?: AcpMcpServerConfig[];
  threadId?: string;
}): Record<string, unknown> {
  const cleanModel = (input.model || "").trim();
  const useModel =
    cleanModel &&
    cleanModel !== "default" &&
    cleanModel !== "demo" &&
    cleanModel !== "demo-local"
      ? cleanModel
      : undefined;
  const { sandbox, approvalPolicy } = mapAuthPresetToCodexAppServer(input.authPreset);
  const config = buildCodexMcpConfigMap(input.mcpServers);
  return {
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(useModel ? { model: useModel } : {}),
    cwd: input.cwd,
    sandbox,
    approvalPolicy,
    ...(config ? { config } : {}),
  };
}

/** Older GPT-5 entries used "max" as Tedcub's alias for the Codex "xhigh" setting. */
export function codexWireEffort(model?: string, effort?: ThinkingEffort, supportsMaxEffort?: boolean): ThinkingEffort | undefined {
  return effort === "max" && !supportsMaxEffort && /^gpt-5(?:[.-]|$)/.test(model ?? "") ? "xhigh" : effort;
}

export function buildCodexAppServerTurnParams(input: {
  threadId: string;
  prompt: string;
  cwd: string;
  model?: string;
  effort?: ThinkingEffort;
  supportsMaxEffort?: boolean;
  authPreset?: CodexAuthPreset;
  additionalDirectories?: string[];
}): Record<string, unknown> {
  const cleanModel = (input.model || "").trim();
  const useModel =
    cleanModel &&
    cleanModel !== "default" &&
    cleanModel !== "demo" &&
    cleanModel !== "demo-local"
      ? cleanModel
      : undefined;
  const { approvalPolicy } = mapAuthPresetToCodexAppServer(input.authPreset);
  const effort = codexWireEffort(input.model, input.effort, input.supportsMaxEffort);
  const sandboxPolicy = input.authPreset === "readonly"
    ? { type: "readOnly", networkAccess: false }
    : input.authPreset === "workspace" && input.additionalDirectories?.length
      ? { type: "workspaceWrite", writableRoots: input.additionalDirectories, networkAccess: false }
      : undefined;
  return {
    threadId: input.threadId,
    input: [{ type: "text", text: input.prompt, text_elements: [] }],
    cwd: input.cwd,
    approvalPolicy,
    ...(sandboxPolicy ? { sandboxPolicy } : {}),
    ...(useModel ? { model: useModel } : {}),
    ...(effort ? { effort } : {}),
  };
}

/**
 * Persistent bidirectional JSON-RPC 2.0 client over `codex app-server` stdio.
 * Keeps threads warm across turns, supports mid-turn `turn/interrupt`, and routes
 * `item/commandExecution/requestApproval` & `item/fileChange/requestApproval`
 * directly to Tedcub's interactive permission pipeline.
 */
export class CodexAppServerDaemon {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private stdoutBuf = "";
  private readonly pending = new Map<JsonRpcId, PendingRpc>();
  private readonly turnsByThread = new Map<string, ActiveTurnHandlers>();
  private readonly usageByThread = new Map<string, StepTokenUsage>();
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly binary: string) {}

  isRunning(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null && this.initialized);
  }

  async ensureReady(): Promise<void> {
    if (this.isRunning()) {
      this.clearIdleTimer();
      return;
    }
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.spawnAndInitialize();
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async spawnAndInitialize(): Promise<void> {
    this.dispose();
    const proc = spawn(this.binary, ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.proc = proc;
    this.stdoutBuf = "";

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.stdoutBuf += chunk;
      let nl = this.stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (line) this.handleLine(line);
        nl = this.stdoutBuf.indexOf("\n");
      }
    });

    let stderrTail = "";
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });

    proc.on("exit", (code, sig) => {
      const err = new Error(
        `codex app-server exited (code=${code ?? "null"}, signal=${sig ?? "none"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
      );
      this.failAll(err);
      this.proc = null;
      this.initialized = false;
    });

    proc.on("error", (err) => {
      this.failAll(err instanceof Error ? err : new Error(String(err)));
      this.proc = null;
      this.initialized = false;
    });

    await this.request("initialize", {
      clientInfo: { name: "tedcub", version: "0.1.33" },
      capabilities: { experimentalApi: true },
    }, 15_000);
    this.notify("initialized", {});
    this.initialized = true;
  }

  async listModels(): Promise<unknown[]> {
    try {
      await this.ensureReady();
      const { data } = await this.request<{ data?: unknown[] }>("model/list", { limit: 100 }, 4_000);
      return Array.isArray(data) ? data : [];
    } finally {
      if (!this.turnsByThread.size) this.scheduleIdleShutdown();
    }
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const [, h] of this.turnsByThread) {
      h.onProcessClosed(err);
    }
    this.turnsByThread.clear();
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.writeJson({ jsonrpc: "2.0", method, params });
  }

  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server RPC timeout: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        this.writeJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  registerTurn(threadId: string, handlers: ActiveTurnHandlers): void {
    this.clearIdleTimer();
    this.turnsByThread.set(threadId, handlers);
  }

  getThreadUsage(threadId: string): StepTokenUsage | undefined {
    return this.usageByThread.get(threadId);
  }

  unregisterTurn(threadId: string): void {
    this.turnsByThread.delete(threadId);
    if (this.turnsByThread.size === 0) {
      this.scheduleIdleShutdown();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(idleMs = 10 * 60_000): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.turnsByThread.size === 0) {
        this.dispose();
      }
    }, idleMs);
    this.idleTimer.unref();
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = typeof msg.id === "number";
    const method = typeof msg.method === "string" ? msg.method : null;

    // 1. JSON-RPC Response to our client request
    if (hasId && !method) {
      const p = this.pending.get(msg.id as number);
      if (!p) return;
      this.pending.delete(msg.id as number);
      clearTimeout(p.timer);
      if (msg.error) {
        const errObj = msg.error as { message?: string; code?: number };
        p.reject(
          new Error(errObj.message || `codex app-server error code=${errObj.code ?? "unknown"}`),
        );
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    const params = (msg.params && typeof msg.params === "object"
      ? msg.params
      : {}) as Record<string, unknown>;
    const threadId = typeof params.threadId === "string" ? params.threadId : "";

    // 2. Bidirectional ServerRequest (e.g. approval requests)
    if (hasId && method) {
      const handler = threadId ? this.turnsByThread.get(threadId) : undefined;
      if (!handler) {
        this.writeJson({
          jsonrpc: "2.0",
          id: msg.id as number,
          result: resolveCodexNonExecServerRequest(method, {}),
        });
        return;
      }
      handler
        .onServerRequest(msg.id as number, method, params)
        .then((result) => {
          try {
            this.writeJson({ jsonrpc: "2.0", id: msg.id as number, result });
          } catch {
            // process already gone
          }
        })
        .catch(() => {
          try {
            this.writeJson({
              jsonrpc: "2.0",
              id: msg.id as number,
              result: resolveCodexNonExecServerRequest(method, {}),
            });
          } catch {
            // ignore
          }
        });
      return;
    }

    // 3. ServerNotification
    if (method && threadId) {
      const handler = this.turnsByThread.get(threadId);
      handler?.onNotification(method, params);
      if (method === "thread/tokenUsage/updated") {
        const total = readTokenUsage((params.tokenUsage as { total?: unknown } | undefined)?.total);
        const previous = this.usageByThread.get(threadId);
        if (total && (!previous || subtractUsage(total, previous))) this.usageByThread.set(threadId, total);
      }
    }
  }

  dispose(): void {
    this.clearIdleTimer();
    this.usageByThread.clear();
    const proc = this.proc;
    this.proc = null;
    this.initialized = false;
    if (proc && !proc.killed && proc.exitCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}

const daemonPoolByBinary = new Map<string, CodexAppServerDaemon>();

function getOrCreateDaemon(binary: string): CodexAppServerDaemon {
  let daemon = daemonPoolByBinary.get(binary);
  if (!daemon) {
    daemon = new CodexAppServerDaemon(binary);
    daemonPoolByBinary.set(binary, daemon);
  }
  return daemon;
}

export function listCodexAppServerModels(binary: string): Promise<unknown[]> {
  return getOrCreateDaemon(binary).listModels();
}

export function disposeAllCodexAppServerDaemons(): void {
  for (const [, daemon] of daemonPoolByBinary) {
    daemon.dispose();
  }
  daemonPoolByBinary.clear();
}

/**
 * Runs a Codex turn over the persistent `codex app-server` JSON-RPC 2.0 protocol.
 * Returns `null` if disabled via `TEDCUB_CODEX_TRANSPORT=cli` or if `app-server`
 * initialization fails so `runExternalCliTurn` cleanly falls back to `codex exec`.
 */
export async function runCodexAppServerTurn(input: {
  binary: string;
  rawSessionId?: string;
  scopeSessionId: (rawId: string) => string;
  opts: AgyCliRunOptions;
}): Promise<AgyCliRunResult | null> {
  if ((process.env.TEDCUB_CODEX_TRANSPORT || "").trim().toLowerCase() === "cli") {
    return null;
  }

  const { opts } = input;
  const startedAt = Date.now();
  const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : os.homedir();
  const daemon = getOrCreateDaemon(input.binary);

  try {
    await daemon.ensureReady();
  } catch {
    // Binary does not support `app-server` or failed to initialize -> fallback to `codex exec`
    return null;
  }

  const steps: ExecutionStep[] = [];
  const stepMap = new Map<string, ExecutionStep>();
  const stepStartMs = new Map<string, number>();
  const rawToolCalls: RawAgyToolCallEvent[] = [];
  const upsertStep = (step: ExecutionStep) => {
    const existing = stepMap.get(step.id);
    if (existing) Object.assign(existing, step);
    else {
      stepMap.set(step.id, step);
      steps.push(step);
    }
    opts.onStep?.({ ...(stepMap.get(step.id) || step) });
  };

  let threadId = "";
  try {
    if (input.rawSessionId) {
      const resumed = await daemon.request<{ thread?: { id?: string } }>(
        "thread/resume",
        buildCodexAppServerThreadParams({
          threadId: input.rawSessionId,
          model: opts.model,
          cwd,
          authPreset: opts.authPreset,
          mcpServers: opts.mcpServers,
        }),
      );
      threadId = resumed?.thread?.id || input.rawSessionId;
    } else {
      const started = await daemon.request<{ thread?: { id?: string } }>(
        "thread/start",
        buildCodexAppServerThreadParams({
          model: opts.model,
          cwd,
          authPreset: opts.authPreset,
          mcpServers: opts.mcpServers,
        }),
      );
      threadId = started?.thread?.id || "";
    }
  } catch {
    // Fallback cleanly to `codex exec` if thread start/resume fails on protocol mismatch
    return null;
  }

  if (!threadId) return null;

  let streamedText = "";
  let ttftMs: number | null = null;
  let activeTurnId: string | null = null;
  let lastStepUsage: StepTokenUsage | undefined;
  let baselineUsage = daemon.getThreadUsage(threadId);
  let latestUsage = baselineUsage;
  let turnUsage: StepTokenUsage | undefined;
  const pendingUsage: Record<string, unknown>[] = [];
  let contextWindow: number | undefined;
  let aborted = false;

  const emitDelta = (delta: string) => {
    if (!delta) return;
    if (ttftMs === null) ttftMs = Date.now() - startedAt;
    streamedText += delta;
    opts.onDelta?.(delta);
  };

  const updateTurnUsage = (params: Record<string, unknown>) => {
    if (!activeTurnId) {
      pendingUsage.push(params);
      return;
    }
    if (params.turnId !== activeTurnId) return;
    const usage = params.tokenUsage as { last?: unknown; total?: unknown; modelContextWindow?: number } | undefined;
    const last = readTokenUsage(usage?.last);
    const total = readTokenUsage(usage?.total);
    const delta = total && latestUsage && subtractUsage(total, latestUsage);
    if (total && latestUsage && !delta) return;
    if (typeof usage?.modelContextWindow === "number" && Number.isFinite(usage.modelContextWindow) && usage.modelContextWindow > 0) {
      contextWindow = usage.modelContextWindow;
    }
    if (total) {
      if (delta && !delta.freshInputTokens && !delta.cacheReadTokens && !delta.outputTokens) return;
      // With no observed thread baseline, subtract the first verified step from its total.
      // This excludes prior history even if a resumed thread doesn't replay its usage.
      baselineUsage ??= (last && subtractUsage(total, last)) ?? total;
      latestUsage = total;
      turnUsage = subtractUsage(total, baselineUsage);
    }
    if (last && last.freshInputTokens + last.cacheReadTokens > 0) lastStepUsage = last;
  };

  const setActiveTurnId = (id: unknown) => {
    if (activeTurnId || typeof id !== "string" || !id) return;
    activeTurnId = id;
    for (const event of pendingUsage) updateTurnUsage(event);
    pendingUsage.length = 0;
  };

  return await new Promise<AgyCliRunResult>((resolve) => {
    let settled = false;
    const finish = (res: AgyCliRunResult) => {
      if (settled) return;
      settled = true;
      daemon.unregisterTurn(threadId);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const onAbort = () => {
      aborted = true;
      if (activeTurnId) {
        daemon
          .request("turn/interrupt", { threadId, turnId: activeTurnId }, 5_000)
          .catch(() => {});
      }
      finish({
        ok: false,
        aborted: true,
        text: streamedText.trim(),
        sessionId: input.scopeSessionId(threadId),
        resumed: Boolean(input.rawSessionId),
        ttftMs,
        durationMs: Date.now() - startedAt,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        steps,
        rawToolCalls,
        error: "已中止",
      });
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    daemon.registerTurn(threadId, {
      threadId,
      turnId: null,
      onNotification: (method, params) => {
        if (method === "thread/tokenUsage/updated") {
          updateTurnUsage(params);
        } else if (method === "turn/started") {
          setActiveTurnId((params.turn as { id?: unknown } | undefined)?.id);
        } else if (method === "item/agentMessage/delta") {
          if (typeof params.delta === "string") emitDelta(params.delta);
        } else if (method === "item/started" || method === "item/completed") {
          const item = (params.item && typeof params.item === "object"
            ? params.item
            : null) as Record<string, unknown> | null;
          if (!item) return;
          const itemId = typeof item.id === "string" ? item.id : `codex_item_${Date.now()}`;
          const itemType = typeof item.type === "string" ? item.type : "tool";
          if (itemType === "agentMessage" && method === "item/completed") {
            if (!streamedText && typeof item.text === "string") {
              emitDelta(item.text);
            }
            return;
          }
          if (
            itemType === "commandExecution" ||
            itemType === "fileChange" ||
            itemType === "mcpToolCall"
          ) {
            const title =
              itemType === "commandExecution"
                ? typeof item.command === "string"
                  ? item.command.slice(0, 120)
                  : "shell"
                : itemType === "mcpToolCall"
                  ? String(item.tool || item.server || "mcp")
                  : "file_change";
            if (method === "item/started") {
              stepStartMs.set(itemId, Date.now());
            }
            const t0 = stepStartMs.get(itemId);
            upsertStep({
              id: itemId,
              kind: "tool",
              title,
              state: method === "item/started" ? "active" : "done",
              ...(method === "item/completed" && typeof t0 === "number"
                ? { durationMs: Math.max(0, Date.now() - t0) }
                : {}),
            });
          }
        } else if (method === "turn/completed") {
          const turn = (params.turn && typeof params.turn === "object"
            ? params.turn
            : null) as Record<string, unknown> | null;
          if (activeTurnId && typeof turn?.id === "string" && turn.id !== activeTurnId) return;
          setActiveTurnId(turn?.id);
          const status = typeof turn?.status === "string" ? turn.status : "completed";
          const errObj = turn?.error as { message?: string } | null | undefined;
          const failed = status === "failed" || status === "interrupted";
          finish({
            ok: !failed && !aborted,
            aborted: aborted || status === "interrupted",
            text: streamedText.trim(),
            sessionId: input.scopeSessionId(threadId),
            resumed: Boolean(input.rawSessionId),
            ttftMs,
            durationMs: Date.now() - startedAt,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            steps,
            rawToolCalls,
            lastStepUsage,
            turnUsage,
            contextWindow,
            ...(failed ? { error: errObj?.message || `Codex turn ${status}` } : {}),
          });
        }
      },
      onServerRequest: async (_id, method, params) => {
        if (
          method !== "item/commandExecution/requestApproval" &&
          method !== "item/fileChange/requestApproval"
        ) {
          const builtinBridge = opts.mcpServers?.some(
            (server) => server.type === "http" && server.name === TEDCUB_CODEX_MCP_SERVER,
          );
          if (method === "mcpServer/elicitation/request" && !builtinBridge) return { action: "decline" };
          return resolveCodexNonExecServerRequest(method, params, opts.authPreset, opts.readOnlyWorkflow);
        }
        if (opts.authPreset === "readonly") return { decision: "decline" };
        const toolName = method === "item/commandExecution/requestApproval" ? "run_command" : "file_change";
        const command = typeof params.command === "string" ? params.command : undefined;
        const targetPaths: string[] = [];
        if (typeof params.cwd === "string") targetPaths.push(params.cwd);
        if (typeof params.grantRoot === "string") targetPaths.push(params.grantRoot);
        if (!opts.onPermissionRequest) {
          return {
            decision: opts.authPreset === "workspace" || opts.authPreset === "full-auto" ? "accept" : "decline",
          };
        }
        const authRes = await opts.onPermissionRequest({
          callId: typeof params.itemId === "string" ? params.itemId : undefined,
          toolName,
          title: command ? `bash: ${command.slice(0, 80)}` : toolName,
          detail: JSON.stringify(params).slice(0, 600),
          command,
          targetPaths,
          rawInput: params,
          rawOptions: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "allow_always", kind: "allow_always", name: "Allow for session" },
            { optionId: "reject_once", kind: "reject_once", name: "Decline" },
          ],
        });
        return { decision: authRes.allowed ? "accept" : "decline" };
      },
      onProcessClosed: (err) => {
        finish({
          ok: false,
          aborted,
          text: streamedText.trim(),
          sessionId: input.scopeSessionId(threadId),
          resumed: Boolean(input.rawSessionId),
          ttftMs,
          durationMs: Date.now() - startedAt,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          steps,
          rawToolCalls,
          error: err.message,
        });
      },
    });

    daemon
      .request<{ turn?: { id?: string } }>(
        "turn/start",
        buildCodexAppServerTurnParams({
          threadId,
          prompt: opts.prompt,
          cwd,
          model: opts.model,
          effort: opts.effort,
          supportsMaxEffort: opts.supportsMaxEffort,
          authPreset: opts.authPreset,
          additionalDirectories: opts.additionalDirectories,
        }),
      )
      .then((res) => {
        setActiveTurnId(res?.turn?.id);
      })
      .catch((err) => {
        finish({
          ok: false,
          text: streamedText.trim(),
          sessionId: input.scopeSessionId(threadId),
          resumed: Boolean(input.rawSessionId),
          ttftMs,
          durationMs: Date.now() - startedAt,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          steps,
          rawToolCalls,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  });
}
