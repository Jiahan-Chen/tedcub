import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExecutionStep, StepTokenUsage, ThinkingEffort } from "@chat-sop/sop-kernel";
import type {
  AcpMcpServerConfig,
  AgyCliRunOptions,
  AgyCliRunResult,
  RawAgyToolCallEvent,
} from "./gemini-cli.js";

type SdkQueryFn = (params: {
  prompt: string | AsyncIterable<never>;
  options?: Record<string, unknown>;
}) => AsyncIterable<Record<string, unknown>> & {
  close?: () => void;
  supportedModels?: () => Promise<unknown[]>;
  interrupt?: () => Promise<void>;
};

interface LoadedClaudeAgentSdk {
  query: SdkQueryFn;
}

let cachedSdkPromise: Promise<LoadedClaudeAgentSdk | null> | null = null;

function resolveBundledSdkEntryCandidates(): string[] {
  const candidates: string[] = [];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(here, "../node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"),
      path.resolve(here, "../../harness-pi/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"),
      path.resolve(here, "../../../packages/harness-pi/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"),
    );
  } catch {
    // ignore
  }
  candidates.push(
    path.resolve(process.cwd(), "packages/harness-pi/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"),
    path.resolve(process.cwd(), "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"),
  );
  return Array.from(new Set(candidates));
}

export async function loadClaudeAgentSdk(): Promise<LoadedClaudeAgentSdk | null> {
  if (cachedSdkPromise) return cachedSdkPromise;
  cachedSdkPromise = (async () => {
    try {
      const mod = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
        query?: SdkQueryFn;
      };
      if (typeof mod?.query === "function") {
        return { query: mod.query };
      }
    } catch {
      // Fall through to workspace-local ESM entry (needed when running from bundled packages/server/dist/server.mjs)
    }
    for (const candidate of resolveBundledSdkEntryCandidates()) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const mod = (await import(pathToFileURL(candidate).href)) as unknown as {
          query?: SdkQueryFn;
        };
        if (typeof mod?.query === "function") {
          return { query: mod.query };
        }
      } catch {
        // try next candidate
      }
    }
    return null;
  })();
  return cachedSdkPromise;
}

/** Query the installed CLI's catalog without submitting a prompt or saving a conversation. */
export async function listClaudeModels(binary: string): Promise<unknown[]> {
  const sdk = await loadClaudeAgentSdk();
  if (!sdk) return [];
  const abortController = new AbortController();
  const query = sdk.query({
    prompt: { async *[Symbol.asyncIterator]() {} },
    options: { pathToClaudeCodeExecutable: binary, persistSession: false, abortController },
  });
  if (!query.supportedModels) {
    query.close?.();
    return [];
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      query.supportedModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Claude model catalog timed out")), 2500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    abortController.abort();
    query.close?.();
  }
}


export function mapAuthPresetToClaudePermissionMode(
  authPreset?: "readonly" | "workspace" | "full-auto",
): "plan" | "acceptEdits" | "bypassPermissions" | "default" {
  if (authPreset === "readonly") return "plan";
  if (authPreset === "workspace") return "acceptEdits";
  if (authPreset === "full-auto") return "bypassPermissions";
  return "default";
}

export function buildClaudeSdkMcpServers(
  servers?: AcpMcpServerConfig[],
): Record<string, Record<string, unknown>> | undefined {
  if (!servers || servers.length === 0) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const srv of servers) {
    if (srv.type === "http") {
      const headers: Record<string, string> = {};
      for (const h of srv.headers || []) {
        if (h.name && h.value) headers[h.name] = h.value;
      }
      out[srv.name] = {
        type: "http",
        url: srv.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    } else if (srv.type === "stdio") {
      const env: Record<string, string> = {};
      for (const e of srv.env || []) {
        if (e.name) env[e.name] = e.value;
      }
      out[srv.name] = {
        type: "stdio",
        command: srv.command,
        args: srv.args || [],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildClaudeSdkOptions(input: {
  binary: string;
  cwd: string;
  model?: string;
  rawSessionId?: string;
  effort?: ThinkingEffort;
  authPreset?: "readonly" | "workspace" | "full-auto";
  mcpServers?: AcpMcpServerConfig[];
  additionalDirectories?: string[];
  readOnlyWorkflow?: boolean;
  abortController: AbortController;
  canUseTool?: (
    toolName: string,
    toolInput: Record<string, unknown>,
    options: { signal: AbortSignal; blockedPath?: string; toolUseID?: string },
  ) => Promise<Record<string, unknown>>;
}): Record<string, unknown> {
  const cleanModel = (input.model || "").trim();
  const useModel =
    cleanModel &&
    cleanModel !== "default" &&
    cleanModel !== "demo" &&
    cleanModel !== "demo-local"
      ? cleanModel
      : undefined;

  const permissionMode = mapAuthPresetToClaudePermissionMode(input.authPreset);
  const mcpServers = buildClaudeSdkMcpServers(input.mcpServers);

  const options: Record<string, unknown> = {
    pathToClaudeCodeExecutable: input.binary,
    cwd: input.cwd,
    permissionMode,
    abortController: input.abortController,
    includePartialMessages: true,
    ...(permissionMode === "bypassPermissions"
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(useModel ? { model: useModel } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.rawSessionId ? { resume: input.rawSessionId } : {}),
    ...(input.authPreset === "workspace" && input.additionalDirectories?.length
      ? { additionalDirectories: input.additionalDirectories }
      : {}),
    ...(input.readOnlyWorkflow ? { tools: ["Read", "Glob", "Grep"] } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(input.canUseTool ? { canUseTool: input.canUseTool } : {}),
  };
  return options;
}

function extractTextFromBlocks(blocks: unknown): string {
  if (typeof blocks === "string") return blocks;
  if (!Array.isArray(blocks)) return "";
  const chunks: string[] = [];
  for (const item of blocks) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      chunks.push(rec.text);
    }
  }
  return chunks.join("");
}

function extractTargetPaths(input: Record<string, unknown>, cwd: string): string[] {
  const out = new Set<string>();
  for (const key of ["path", "file_path", "filePath", "target", "directory"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      out.add(path.isAbsolute(val) ? path.resolve(val) : path.resolve(cwd, val));
    }
  }
  return Array.from(out);
}

/**
 * Runs a Claude Code turn via the official `@anthropic-ai/claude-agent-sdk` (`query()`),
 * pointing `pathToClaudeCodeExecutable` at the locally installed `claude` binary
 * (zero credential interception) with native bidirectional `canUseTool` approval,
 * MCP server passthrough, `effort` control, and abort propagation.
 *
 * Returns `null` if the SDK is unavailable so callers can cleanly fall back to `claude -p`.
 */
export async function runClaudeAgentSdkTurn(input: {
  binary: string;
  rawSessionId?: string;
  scopeSessionId: (rawId: string) => string;
  opts: AgyCliRunOptions;
}): Promise<AgyCliRunResult | null> {
  if ((process.env.TEDCUB_CLAUDE_TRANSPORT || "").trim().toLowerCase() === "cli") {
    return null;
  }
  const sdk = await loadClaudeAgentSdk();
  if (!sdk) return null;

  const { opts } = input;
  const startedAt = Date.now();
  const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : os.homedir();
  const abortController = new AbortController();

  const onExternalAbort = () => {
    abortController.abort(opts.signal?.reason || new Error("aborted"));
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      return {
        ok: false,
        aborted: true,
        text: "",
        sessionId: input.rawSessionId ? input.scopeSessionId(input.rawSessionId) : "",
        resumed: Boolean(input.rawSessionId),
        ttftMs: null,
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        steps: [],
        error: "已中止",
      };
    }
    opts.signal.addEventListener("abort", onExternalAbort, { once: true });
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

  let streamedText = "";
  let finalText = "";
  let capturedSessionId = input.rawSessionId || "";
  let ttftMs: number | null = null;
  let lastStepUsage: StepTokenUsage | undefined;
  let turnUsage: StepTokenUsage | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;

  const canUseTool = opts.onPermissionRequest
    ? async (
        toolName: string,
        toolInput: Record<string, unknown>,
        ctx: { signal: AbortSignal; blockedPath?: string; toolUseID?: string },
      ): Promise<Record<string, unknown>> => {
        const command =
          typeof toolInput.command === "string"
            ? toolInput.command
            : typeof toolInput.cmd === "string"
              ? toolInput.cmd
              : undefined;
        const targetPaths = extractTargetPaths(toolInput, cwd);
        if (ctx.blockedPath) {
          targetPaths.push(ctx.blockedPath);
        }
        const guard = opts.onRawToolCall?.({
          callId: ctx.toolUseID || `claude_perm_${Date.now()}`,
          toolName,
          status: "in_progress",
          rawInput: toolInput,
          paths: targetPaths,
          command,
        });
        if (guard?.blocked) {
          return {
            behavior: "deny",
            message: guard.reason || "Blocked by Tedcub policy guard",
            ...(guard.abortTurn ? { interrupt: true } : {}),
            ...(ctx.toolUseID ? { toolUseID: ctx.toolUseID } : {}),
          };
        }
        const authRes = await opts.onPermissionRequest!({
          callId: ctx.toolUseID,
          toolName,
          title: toolName,
          detail: JSON.stringify(toolInput).slice(0, 600),
          command,
          targetPaths,
          rawInput: toolInput,
          rawOptions: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "allow_always", kind: "allow_always", name: "Allow for session" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        });
        if (authRes.allowed) {
          return {
            behavior: "allow",
            updatedInput: toolInput,
            ...(ctx.toolUseID ? { toolUseID: ctx.toolUseID } : {}),
          };
        }
        return {
          behavior: "deny",
          message: authRes.reason || "Denied by Tedcub permission policy",
          ...(ctx.toolUseID ? { toolUseID: ctx.toolUseID } : {}),
        };
      }
    : undefined;

  const sdkOptions = buildClaudeSdkOptions({
    binary: input.binary,
    cwd,
    model: opts.model,
    rawSessionId: input.rawSessionId,
    effort: opts.effort,
    authPreset: opts.authPreset,
    additionalDirectories: opts.additionalDirectories,
    readOnlyWorkflow: opts.readOnlyWorkflow,
    mcpServers: opts.mcpServers,
    abortController,
    canUseTool,
  });

  const emitDelta = (chunk: string) => {
    if (!chunk) return;
    if (ttftMs === null) ttftMs = Date.now() - startedAt;
    streamedText += chunk;
    opts.onDelta?.(chunk);
  };

  let queryStream: ReturnType<SdkQueryFn> | null = null;
  try {
    queryStream = sdk.query({ prompt: opts.prompt, options: sdkOptions });
    for await (const msg of queryStream) {
      if (!msg || typeof msg !== "object") continue;
      if (typeof msg.session_id === "string" && msg.session_id.trim()) {
        capturedSessionId = msg.session_id.trim();
      }
      const msgType = typeof msg.type === "string" ? msg.type : "";
      if (msgType === "stream_event") {
        const ev = (msg.event && typeof msg.event === "object"
          ? msg.event
          : null) as Record<string, unknown> | null;
        if (ev?.type === "content_block_delta") {
          const delta = ev.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string") {
            emitDelta(delta.text);
          }
        }
      } else if (msgType === "assistant") {
        const inner = msg.message as Record<string, unknown> | undefined;
        const blocks = Array.isArray(inner?.content) ? inner.content : [];
        for (const blk of blocks) {
          if (!blk || typeof blk !== "object") continue;
          const b = blk as Record<string, unknown>;
          if (b.type === "tool_use") {
            const callId = typeof b.id === "string" ? b.id : `claude_sdk_${Date.now()}`;
            const toolName = typeof b.name === "string" ? b.name : "tool";
            const toolInput = (b.input && typeof b.input === "object"
              ? b.input
              : {}) as Record<string, unknown>;
            const command = typeof toolInput.command === "string" ? toolInput.command : undefined;
            const paths = extractTargetPaths(toolInput, cwd);
            rawToolCalls.push({
              callId,
              toolName,
              status: "in_progress",
              rawInput: toolInput,
              paths,
              command,
            });
            stepStartMs.set(callId, Date.now());
            upsertStep({
              id: callId,
              kind: "tool",
              title: toolName,
              detail: JSON.stringify(toolInput).slice(0, 300),
              state: "active",
            });
          } else if (b.type === "text" && typeof b.text === "string" && !streamedText) {
            emitDelta(b.text);
          }
        }
        const usage = inner?.usage as Record<string, unknown> | undefined;
        if (usage) {
          if (typeof usage.input_tokens === "number") {
            lastStepUsage = {
              freshInputTokens: usage.input_tokens + (Number(usage.cache_creation_input_tokens) || 0),
              cacheReadTokens: Number(usage.cache_read_input_tokens) || 0,
              outputTokens: Number(usage.output_tokens) || 0,
            };
          }
          if (typeof usage.input_tokens === "number") inputTokens = usage.input_tokens;
          if (typeof usage.output_tokens === "number") outputTokens = usage.output_tokens;
          if (typeof usage.cache_read_input_tokens === "number") {
            cacheReadTokens = usage.cache_read_input_tokens;
          }
        }
      } else if (msgType === "user") {
        const inner = msg.message as Record<string, unknown> | undefined;
        const blocks = Array.isArray(inner?.content) ? inner.content : [];
        for (const blk of blocks) {
          if (!blk || typeof blk !== "object") continue;
          const b = blk as Record<string, unknown>;
          if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
            const existing = stepMap.get(b.tool_use_id);
            if (existing) {
              const t0 = stepStartMs.get(b.tool_use_id);
              upsertStep({
                ...existing,
                state: b.is_error ? "error" : "done",
                ...(typeof t0 === "number" ? { durationMs: Math.max(0, Date.now() - t0) } : {}),
              });
            }
          }
        }
      } else if (msgType === "result") {
        const resultText =
          typeof msg.result === "string"
            ? msg.result
            : extractTextFromBlocks(msg.result);
        if (resultText) finalText = resultText;
        const usage = msg.usage as Record<string, unknown> | undefined;
        if (usage) {
          if (typeof usage.input_tokens === "number") inputTokens = usage.input_tokens;
          if (typeof usage.output_tokens === "number") outputTokens = usage.output_tokens;
          if (typeof usage.cache_read_input_tokens === "number") {
            cacheReadTokens = usage.cache_read_input_tokens;
          }
          if (typeof usage.input_tokens === "number") {
            turnUsage = {
              freshInputTokens: usage.input_tokens + (Number(usage.cache_creation_input_tokens) || 0),
              cacheReadTokens: Number(usage.cache_read_input_tokens) || 0,
              outputTokens: Number(usage.output_tokens) || 0,
            };
          }
        }
        if (msg.is_error) {
          const errStr =
            typeof msg.subtype === "string"
              ? `${msg.subtype}: ${resultText || "Claude SDK error"}`
              : resultText || "Claude SDK error";
          return {
            ok: false,
            text: streamedText || finalText,
            sessionId: capturedSessionId ? input.scopeSessionId(capturedSessionId) : "",
            resumed: Boolean(input.rawSessionId),
            ttftMs,
            durationMs: Date.now() - startedAt,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            steps,
            rawToolCalls,
            error: errStr,
          };
        }
      }
    }

    const outText = (streamedText || finalText).trim();
    return {
      ok: Boolean(outText) || !abortController.signal.aborted,
      aborted: abortController.signal.aborted,
      text: outText,
      sessionId: capturedSessionId ? input.scopeSessionId(capturedSessionId) : "",
      resumed: Boolean(input.rawSessionId),
      ttftMs,
      durationMs: Date.now() - startedAt,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      lastStepUsage,
      turnUsage,
      steps,
      rawToolCalls,
    };
  } catch (err) {
    const isAborted = abortController.signal.aborted;
    return {
      ok: false,
      aborted: isAborted,
      text: (streamedText || finalText).trim(),
      sessionId: capturedSessionId ? input.scopeSessionId(capturedSessionId) : "",
      resumed: Boolean(input.rawSessionId),
      ttftMs,
      durationMs: Date.now() - startedAt,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      steps,
      rawToolCalls,
      error: isAborted ? "已中止" : err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (opts.signal) {
      opts.signal.removeEventListener("abort", onExternalAbort);
    }
    try {
      queryStream?.close?.();
    } catch {
      // ignore close error
    }
  }
}
