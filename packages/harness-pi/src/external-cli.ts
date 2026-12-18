import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExecutionStep, RoomAuthPreset, StepTokenUsage, ThinkingEffort } from "@chat-sop/sop-kernel";
import { isExternalCliMode, type ExternalCliPluginId } from "@chat-sop/provider-plugins";
import { runClaudeAgentSdkTurn } from "./claude-agent-sdk-client.js";
import { codexTedcubMcpApprovalTools, codexWireEffort, listCodexAppServerModels, runCodexAppServerTurn, TEDCUB_CODEX_MCP_SERVER } from "./codex-app-server-client.js";
import {
  resolveTurnTimeouts,
  type AcpMcpServerConfig,
  type AgyCliRunOptions,
  type AgyCliRunResult,
  type RawAgyToolCallEvent,
} from "./gemini-cli.js";
import { extractRawPathsFromToolInput } from "./agy-acp-client.js";
import { InTurnWatermark } from "./turn-watermark.js";
import {
  killProcessTree,
  probeProcessTreeActivity,
  processGuard,
  resolvePlatformSpawn,
} from "./process-guard.js";

export type GenericExternalCliProvider = Exclude<ExternalCliPluginId, "gemini-cli">;

export function getReadOnlyWorkflowCliError(mode: string): string | undefined {
  if (isExternalCliMode(mode) && mode !== "codex-cli" && mode !== "claude-cli") {
    return `Permission denied: ${mode} cannot enforce the read-only workflow tool boundary.`;
  }
}

export interface DetectedCliRuntime {
  id: ExternalCliPluginId | "ninerouter" | "zengate" | "ollama";
  binary: string;
  installed: boolean;
  resolvedPath: string | null;
}

export interface ExternalCliHealthProbe {
  provider: ExternalCliPluginId;
  ok: boolean;
  installed: boolean;
  binary: string;
  resolvedPath: string | null;
  version?: string;
  reasonCode?: "not_installed" | "not_executable" | "exec_error";
  warningZh?: string;
  warningEn?: string;
  installCommand?: string;
  loginCommand?: string;
}

const CLI_META_MAP: Record<
  ExternalCliPluginId,
  { label: string; binary: string; installCommand?: string; loginCommand?: string }
> = {
  "gemini-cli": {
    label: "Antigravity CLI (agy)",
    binary: "agy",
    loginCommand: "agy login",
  },
  "claude-cli": {
    label: "Claude Code CLI (claude)",
    binary: "claude",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    loginCommand: "claude login",
  },
  "codex-cli": {
    label: "Codex CLI (codex)",
    binary: "codex",
    installCommand: "npm install -g @openai/codex",
    loginCommand: "codex login",
  },
  "opencode-cli": {
    label: "OpenCode CLI (opencode)",
    binary: "opencode",
    installCommand: "npm install -g opencode-ai",
    loginCommand: "opencode auth login",
  },
};

/**
 * Lightweight, non-blocking health probe for an external CLI runner when a user enables
 * or selects it. Verifies binary presence and basic executability within 2.5s without
 * burning model tokens or blocking the server event loop.
 */
export async function probeExternalCliHealth(
  provider: ExternalCliPluginId,
): Promise<ExternalCliHealthProbe> {
  const meta = CLI_META_MAP[provider];
  const resolvedPath = resolveExternalCliBinary(provider);
  if (!resolvedPath) {
    const installHintZh = meta.installCommand
      ? `请先安装（\`${meta.installCommand}\`）${meta.loginCommand ? `并执行 \`${meta.loginCommand}\` 登录` : ""}，或点击下方「用 AI 一键配置」。`
      : `请先安装 ${meta.label} 并完成登录，或点击下方「用 AI 一键配置」。`;
    const installHintEn = meta.installCommand
      ? `Install it (\`${meta.installCommand}\`)${meta.loginCommand ? ` and sign in via \`${meta.loginCommand}\`` : ""}, or use AI Setup below.`
      : `Install and sign in to ${meta.label}, or use AI Setup below.`;
    return {
      provider,
      ok: false,
      installed: false,
      binary: meta.binary,
      resolvedPath: null,
      reasonCode: "not_installed",
      warningZh: `未在本机检测到 ${meta.label}。${installHintZh}`,
      warningEn: `${meta.label} was not detected on this machine. ${installHintEn}`,
      installCommand: meta.installCommand,
      loginCommand: meta.loginCommand,
    };
  }

  return await new Promise<ExternalCliHealthProbe>((resolve) => {
    const launch = resolvePlatformSpawn(resolvedPath, ["--version"]);
    execFile(
      launch.command,
      launch.args,
      {
        timeout: 4000,
        shell: launch.shell,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        const versionLine =
          String(stdout || stderr || "")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean)
            ?.slice(0, 80) || undefined;
        if (!err) {
          resolve({
            provider,
            ok: true,
            installed: true,
            binary: meta.binary,
            resolvedPath,
            version: versionLine,
            installCommand: meta.installCommand,
            loginCommand: meta.loginCommand,
          });
          return;
        }
        const errCode = (err as NodeJS.ErrnoException).code;
        if (errCode === "ENOENT" || errCode === "EACCES" || errCode === "EPERM") {
          resolve({
            provider,
            ok: false,
            installed: false,
            binary: meta.binary,
            resolvedPath,
            reasonCode: "not_executable",
            warningZh: `找到 ${meta.binary}（${resolvedPath}），但无法执行（${errCode}）。请检查文件权限或重新安装。`,
            warningEn: `Found ${meta.binary} (${resolvedPath}) but cannot execute it (${errCode}). Check permissions or reinstall.`,
            installCommand: meta.installCommand,
            loginCommand: meta.loginCommand,
          });
          return;
        }
        // Some CLIs print version/help or exit non-zero on `--version` or time out slowly while loading;
        // if the binary exists and spawned, treat as installed & ready (runtime fallback still guards live turns).
        resolve({
          provider,
          ok: true,
          installed: true,
          binary: meta.binary,
          resolvedPath,
          version: versionLine,
          installCommand: meta.installCommand,
          loginCommand: meta.loginCommand,
        });
      },
    );
  });
}

const SESSION_PREFIX_MAP: Record<GenericExternalCliProvider, string> = {
  "claude-cli": "claude:",
  "codex-cli": "codex:",
  "opencode-cli": "opencode:",
};

function isWindowsExecutableFile(fullPath: string): boolean {
  try {
    const st = fs.statSync(fullPath);
    if (!st.isFile()) return false;
    return /\.(?:exe|cmd|bat|com)$/i.test(fullPath);
  } catch {
    return false;
  }
}

export function findExecutableInPath(binName: string, extraDirs: string[] = []): string | null {
  if (!binName) return null;
  const isWin = process.platform === "win32";
  const winExts = isWin
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e === ".exe" || e === ".cmd" || e === ".bat" || e === ".com")
    : [];
  const orderedWinExts = winExts.length > 0 ? winExts : [".exe", ".cmd", ".bat", ".com"];

  if (binName.includes("/") || binName.includes("\\")) {
    if (isWin) {
      if (isWindowsExecutableFile(binName)) return binName;
      for (const ext of orderedWinExts) {
        const candidate = `${binName}${ext}`;
        if (isWindowsExecutableFile(candidate)) return candidate;
      }
      return null;
    }
    try {
      fs.accessSync(binName, fs.constants.X_OK);
      return binName;
    } catch {
      return null;
    }
  }

  const home = os.homedir();
  const winExtraDirs = isWin
    ? [
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "agy", "bin") : "",
        process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Ollama") : "",
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : "",
        path.join(home, "scoop", "shims"),
        path.join(home, ".cargo", "bin"),
      ].filter(Boolean)
    : ["/opt/homebrew/bin", "/usr/local/bin"];

  const pathDirs = [
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
    path.join(home, ".local", "bin"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".bun", "bin"),
    ...winExtraDirs,
    ...extraDirs,
  ];
  const seen = new Set<string>();
  const hasExplicitWinExt = isWin && /\.(?:exe|cmd|bat|com)$/i.test(binName);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);

    if (isWin) {
      const candidates = hasExplicitWinExt
        ? [path.join(dir, binName)]
        : orderedWinExts.map((ext) => path.join(dir, `${binName}${ext}`));
      for (const full of candidates) {
        if (isWindowsExecutableFile(full)) {
          return full;
        }
      }
      continue;
    }

    const full = path.join(dir, binName);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      }
    } catch {
      // continue
    }
  }
  return null;
}

export async function listCodexModels(): Promise<unknown[]> {
  const binary = resolveExternalCliBinary("codex-cli");
  return binary ? listCodexAppServerModels(binary) : [];
}

export function resolveExternalCliBinary(
  provider: ExternalCliPluginId | "ninerouter" | "zengate" | "ollama",
): string | null {
  const envOverride =
    provider === "gemini-cli"
      ? process.env.AGY_CLI_BIN
      : provider === "claude-cli"
        ? process.env.CLAUDE_CLI_BIN
        : provider === "codex-cli"
          ? process.env.CODEX_CLI_BIN
          : provider === "opencode-cli"
            ? process.env.OPENCODE_CLI_BIN
            : provider === "ninerouter"
              ? process.env.NINEROUTER_BIN
              : provider === "ollama"
                ? process.env.OLLAMA_BIN
                : process.env.ZEN_GATE_BIN || process.env.ZENGATE_BIN;
  if (envOverride?.trim()) {
    return findExecutableInPath(envOverride.trim());
  }
  if (provider === "ninerouter") {
    return findExecutableInPath("9router");
  }
  if (provider === "ollama") {
    if (process.platform === "win32") {
      const winCandidates = [
        process.env.LOCALAPPDATA
          ? path.join(process.env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe")
          : "",
        process.env.ProgramFiles
          ? path.join(process.env.ProgramFiles, "Ollama", "ollama.exe")
          : "",
      ].filter(Boolean);
      for (const cliPath of winCandidates) {
        if (isWindowsExecutableFile(cliPath)) return cliPath;
      }
      return findExecutableInPath("ollama");
    }
    for (const cliPath of [
      "/opt/homebrew/bin/ollama",
      "/opt/homebrew/opt/ollama/bin/ollama",
      path.join(os.homedir(), ".local", "bin", "ollama"),
    ]) {
      try {
        if (fs.existsSync(cliPath)) {
          fs.accessSync(cliPath, fs.constants.X_OK);
          return cliPath;
        }
      } catch {
        // continue
      }
    }
    const found = findExecutableInPath("ollama");
    if (found) return found;
    const appBin = "/Applications/Ollama.app/Contents/Resources/ollama";
    try {
      if (fs.existsSync(appBin)) {
        fs.accessSync(appBin, fs.constants.X_OK);
        return appBin;
      }
    } catch {
      // ignore
    }
    return null;
  }
  if (provider === "zengate") {
    const found = findExecutableInPath("zen-gate") || findExecutableInPath("zengate");
    if (found) return found;
    const homeBin = path.join(
      os.homedir(),
      "bin",
      process.platform === "win32" ? "zen-gate.exe" : "zen-gate",
    );
    try {
      if (fs.existsSync(homeBin)) {
        fs.accessSync(homeBin, fs.constants.X_OK);
        return homeBin;
      }
    } catch {
      // ignore
    }
    return null;
  }
  const binaryName =
    provider === "gemini-cli"
      ? "agy"
      : provider === "claude-cli"
        ? "claude"
        : provider === "codex-cli"
          ? "codex"
          : "opencode";
  return findExecutableInPath(binaryName);
}

export function detectInstalledExternalClis(): DetectedCliRuntime[] {
  const targets: Array<{ id: ExternalCliPluginId | "ninerouter" | "zengate" | "ollama"; binary: string }> = [
    { id: "gemini-cli", binary: "agy" },
    { id: "claude-cli", binary: "claude" },
    { id: "codex-cli", binary: "codex" },
    { id: "opencode-cli", binary: "opencode" },
    { id: "ninerouter", binary: "9router" },
    { id: "zengate", binary: "zengate" },
    { id: "ollama", binary: "ollama" },
  ];
  return targets.map((t) => {
    const resolvedPath = resolveExternalCliBinary(t.id);
    return {
      id: t.id,
      binary: t.binary,
      installed: Boolean(resolvedPath),
      resolvedPath,
    };
  });
}

function unwrapScopedSessionId(
  provider: GenericExternalCliProvider,
  stored?: string,
): string | undefined {
  if (!stored) return undefined;
  const prefix = SESSION_PREFIX_MAP[provider];
  if (stored.startsWith(prefix)) {
    const raw = stored.slice(prefix.length).trim();
    return raw || undefined;
  }
  return undefined;
}

function wrapScopedSessionId(provider: GenericExternalCliProvider, rawSessionId: string): string {
  const clean = rawSessionId.trim();
  if (!clean) return "";
  const prefix = SESSION_PREFIX_MAP[provider];
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
}

export interface CliInvocationOptions {
  model?: string;
  prompt: string;
  rawSessionId?: string;
  effort?: ThinkingEffort;
  supportsMaxEffort?: boolean;
  authPreset?: RoomAuthPreset;
  additionalDirectories?: string[];
  readOnlyWorkflow?: boolean;
  isolatedDecision?: boolean;
  mcpConfigPath?: string;
  mcpServers?: AcpMcpServerConfig[];
}

function sanitizeTomlKey(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").trim();
  return cleaned || "tedcub";
}

function formatTomlString(val: string): string {
  return JSON.stringify(val);
}

function buildClaudeMcpConfigJson(servers: AcpMcpServerConfig[]): string | null {
  const mcpServers: Record<string, unknown> = {};
  for (const srv of servers) {
    const key = (srv.name || "tedcub").trim() || "tedcub";
    if (srv.type === "http") {
      const headers: Record<string, string> = {};
      for (const h of srv.headers || []) {
        if (h.name && h.value) headers[h.name] = h.value;
      }
      mcpServers[key] = {
        type: "http",
        url: srv.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    } else if (srv.type === "stdio") {
      const env: Record<string, string> = {};
      for (const e of srv.env || []) {
        if (e.name) env[e.name] = e.value;
      }
      mcpServers[key] = {
        type: "stdio",
        command: srv.command,
        ...(srv.args && srv.args.length > 0 ? { args: srv.args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
  }
  if (Object.keys(mcpServers).length === 0) return null;
  return JSON.stringify({ mcpServers }, null, 2);
}

export function buildCliInvocation(
  provider: GenericExternalCliProvider,
  opts: CliInvocationOptions,
): { args: string[]; stdinText: string | null } {
  const cleanModel = (opts.model || "").trim();
  const useModel =
    cleanModel &&
    cleanModel !== "default" &&
    cleanModel !== "demo" &&
    cleanModel !== "demo-local"
      ? cleanModel
      : "";

  if (provider === "claude-cli") {
    const args = ["-p", "--output-format", "stream-json", "--verbose"];
    if (useModel) {
      args.push("--model", useModel);
    }
    if (opts.effort) {
      args.push("--effort", opts.effort);
    }
    if (opts.authPreset === "readonly") {
      args.push("--permission-mode", "plan");
      if (opts.readOnlyWorkflow) args.push("--tools", "Read,Glob,Grep");
    } else if (opts.authPreset === "workspace") {
      args.push("--permission-mode", "acceptEdits");
    } else if (opts.authPreset === "full-auto") {
      args.push("--permission-mode", "bypassPermissions");
    }
    if (opts.authPreset === "workspace") {
      for (const directory of opts.additionalDirectories || []) args.push("--add-dir", directory);
    }
    if (opts.mcpConfigPath) {
      args.push("--mcp-config", opts.mcpConfigPath);
    }
    if (opts.rawSessionId) {
      args.push("--resume", opts.rawSessionId);
    }
    return { args, stdinText: opts.prompt };
  }

  if (provider === "codex-cli") {
    const isResume = Boolean(opts.rawSessionId);
    const args: string[] = isResume
      ? ["exec", "resume", opts.rawSessionId!, "--json", "--skip-git-repo-check"]
      : ["exec", "--json", "--skip-git-repo-check"];
    if (opts.isolatedDecision) {
      args.push("--ephemeral", "--ignore-user-config", "--ignore-rules",
        "-c", "mcp_servers={}", "-c", "features.hooks=false", "-c", 'web_search="disabled"',
        "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.multi_agent=false",
        "-c", "features.multi_agent_v2=false");
    }
    if (useModel) {
      args.push("--model", useModel);
    }
    const codexEffort = codexWireEffort(opts.model, opts.effort, opts.supportsMaxEffort);
    if (codexEffort) args.push("-c", `model_reasoning_effort=${formatTomlString(codexEffort)}`);
    if (opts.authPreset === "readonly") {
      if (isResume) {
        args.push("-c", 'sandbox_mode="read-only"');
      } else {
        args.push("-s", "read-only");
      }
      if (opts.readOnlyWorkflow) args.push("-c", 'approval_policy="never"');
    } else if (opts.authPreset === "workspace") {
      if (isResume) {
        args.push("-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"');
      } else {
        args.push("-s", "workspace-write", "-c", 'approval_policy="never"');
      }
      if (opts.additionalDirectories?.length) {
        args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(opts.additionalDirectories)}`);
      }
    } else if (opts.authPreset === "full-auto") {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    }
    for (const srv of opts.mcpServers || []) {
      if (srv.type === "http") {
        const key = sanitizeTomlKey(srv.name);
        args.push("-c", `mcp_servers.${key}.url=${formatTomlString(srv.url)}`);
        if (srv.name === TEDCUB_CODEX_MCP_SERVER) {
          args.push("-c", `mcp_servers.${key}.default_tools_approval_mode="prompt"`);
          for (const name of codexTedcubMcpApprovalTools(opts.authPreset, opts.readOnlyWorkflow)) {
            args.push("-c", `mcp_servers.${key}.tools.${name}.approval_mode="approve"`);
          }
        }
        if (srv.headers && srv.headers.length > 0) {
          const pairs = srv.headers
            .filter((h) => h.name && h.value)
            .map((h) => `${formatTomlString(h.name)} = ${formatTomlString(h.value)}`);
          if (pairs.length > 0) {
            args.push("-c", `mcp_servers.${key}.http_headers={ ${pairs.join(", ")} }`);
          }
        }
      }
    }
    args.push("-");
    return { args, stdinText: opts.prompt };
  }

  // opencode-cli: `opencode run --format json [--model <m>] [--session <sid>] <prompt>`
  const args = ["run", "--format", "json"];
  if (useModel) {
    args.push("--model", useModel);
  }
  if (opts.rawSessionId) {
    args.push("--session", opts.rawSessionId);
  }
  args.push(opts.prompt);
  return { args, stdinText: null };
}

function extractTextFromContentBlocks(blocks: unknown): string {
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

/**
 * Unified streaming runner for external AI CLIs (`claude-cli`, `codex-cli`, `opencode-cli`).
 * Mirrors `runAgyCliTurn`'s contract (`AgyCliRunResult`) so Tedcub's segment rollover,
 * live status/step timeline, abort handling, and process-tree cleanup work identically.
 */
export async function runExternalCliTurn(
  provider: GenericExternalCliProvider,
  opts: AgyCliRunOptions,
): Promise<AgyCliRunResult> {
  const accessError = opts.readOnlyWorkflow ? getReadOnlyWorkflowCliError(provider) : undefined;
  if (accessError) throw new Error(accessError);

  const startedAt = Date.now();
  const isZh = opts.locale !== "en";
  const binary = resolveExternalCliBinary(provider);
  const label =
    provider === "claude-cli"
      ? "Claude Code CLI (claude)"
      : provider === "codex-cli"
        ? "Codex CLI (codex)"
        : "OpenCode CLI (opencode)";

  if (!binary) {
    return {
      ok: false,
      text: "",
      sessionId: "",
      resumed: false,
      ttftMs: null,
      durationMs: Date.now() - startedAt,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      steps: [],
      error: isZh
        ? `未在本机检测到 ${label}，请先安装登录或在设置中切换可用模型通道。`
        : `${label} was not found on this machine. Please install/sign in or switch provider in Settings.`,
    };
  }

  const rawSessionId = unwrapScopedSessionId(provider, opts.existingSessionId);

  // Phase 2 protocol upgrade:
  // - claude-cli prefers official @anthropic-ai/claude-agent-sdk (query() + pathToClaudeCodeExecutable + native canUseTool)
  // - codex-cli prefers persistent `codex app-server` bidirectional JSON-RPC (thread persistence + turn/interrupt + approvals)
  // Both fall back seamlessly to CLI subprocess execution when disabled via env or unavailable.
  if (provider === "claude-cli") {
    const sdkResult = await runClaudeAgentSdkTurn({
      binary,
      rawSessionId,
      scopeSessionId: (raw) => wrapScopedSessionId("claude-cli", raw),
      opts,
    });
    if (sdkResult) return sdkResult;
  } else if (provider === "codex-cli" && !opts.isolatedDecision) {
    const appServerResult = await runCodexAppServerTurn({
      binary,
      rawSessionId,
      scopeSessionId: (raw) => wrapScopedSessionId("codex-cli", raw),
      opts,
    });
    if (appServerResult) return appServerResult;
  }

  let tempMcpConfigPath: string | undefined;
  if (provider === "claude-cli" && opts.mcpServers && opts.mcpServers.length > 0) {
    const json = buildClaudeMcpConfigJson(opts.mcpServers);
    if (json) {
      tempMcpConfigPath = path.join(
        os.tmpdir(),
        `tedcub-claude-mcp-${process.pid}-${crypto.randomBytes(6).toString("hex")}.json`,
      );
      try {
        fs.writeFileSync(tempMcpConfigPath, json, { encoding: "utf8", mode: 0o600 });
      } catch {
        tempMcpConfigPath = undefined;
      }
    }
  }
  const cleanupTempMcpConfig = () => {
    if (!tempMcpConfigPath) return;
    const p = tempMcpConfigPath;
    tempMcpConfigPath = undefined;
    try {
      fs.unlinkSync(p);
    } catch {
      // ignore cleanup failure
    }
  };

  const { args, stdinText } = buildCliInvocation(provider, {
    model: opts.model,
    prompt: opts.prompt,
    rawSessionId,
    effort: opts.effort,
    supportsMaxEffort: opts.supportsMaxEffort,
    authPreset: opts.authPreset,
    additionalDirectories: opts.additionalDirectories,
    readOnlyWorkflow: opts.readOnlyWorkflow,
    isolatedDecision: opts.isolatedDecision,
    mcpConfigPath: tempMcpConfigPath,
    mcpServers: opts.mcpServers,
  });

  const timeouts = resolveTurnTimeouts({
    timeoutMs: opts.timeoutMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    toolIdleTimeoutMs: opts.toolIdleTimeoutMs,
    maxTimeoutMs: opts.maxTimeoutMs,
  });

  const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : os.homedir();
  const steps: ExecutionStep[] = [];
  const stepMap = new Map<string, ExecutionStep>();
  const rawToolCallsById = new Map<string, RawAgyToolCallEvent>();
  const rawToolCalls: RawAgyToolCallEvent[] = [];
  const recordRawToolCall = (
    callId: string,
    toolName: string,
    status: string,
    rawInput: Record<string, unknown>,
    command?: string,
    extraPaths?: string[],
  ) => {
    const paths = Array.from(
      new Set([
        ...extractRawPathsFromToolInput(rawInput, command, cwd),
        ...(extraPaths || []).map((p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p))),
      ]),
    );
    const existing = rawToolCallsById.get(callId);
    if (existing) {
      existing.status = status;
      if (Object.keys(rawInput).length > 0) {
        existing.rawInput = { ...existing.rawInput, ...rawInput };
      }
      if (paths.length > 0) {
        existing.paths = Array.from(new Set([...existing.paths, ...paths]));
      }
      if (command) existing.command = command;
    } else {
      const ev: RawAgyToolCallEvent = { callId, toolName, status, rawInput, paths, command };
      rawToolCallsById.set(callId, ev);
      rawToolCalls.push(ev);
    }
  };
  let streamedText = "";
  let finalText = "";
  let capturedSessionId = rawSessionId || "";
  let ttftMs: number | null = null;
  let lastStepUsage: StepTokenUsage | undefined;
  let turnUsage: StepTokenUsage | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let stderrBuf = "";
  let plainStdoutFallback = "";
  let sawStructuredEvent = false;
  let aborted = false;
  let timedOut = false;
  let timeoutReason: "idle" | "tool_idle" | "max_wall_clock" | "context_rollover" | undefined;
  let lastActivityAt = Date.now();
  let activeTools = 0;
  // Black-box in-turn watermark: every structured line a stream-json CLI emits (tool inputs/results,
  // assistant text) is context its session now carries.
  const watermark = new InTurnWatermark(opts.midTurnRolloverTokens ?? 0, opts.prompt);

  const upsertStep = (step: ExecutionStep) => {
    const existing = stepMap.get(step.id);
    if (existing) {
      Object.assign(existing, step);
    } else {
      stepMap.set(step.id, step);
      steps.push(step);
    }
    opts.onStep?.({ ...(stepMap.get(step.id) || step) });
  };

  const emitDelta = (chunk: string) => {
    if (!chunk) return;
    lastActivityAt = Date.now();
    if (ttftMs === null) ttftMs = Date.now() - startedAt;
    streamedText += chunk;
    opts.onDelta?.(chunk);
  };

  const emitFullTextDiff = (nextFull: string) => {
    if (!nextFull) return;
    lastActivityAt = Date.now();
    if (nextFull.startsWith(streamedText)) {
      const diff = nextFull.slice(streamedText.length);
      if (diff) emitDelta(diff);
    } else if (!streamedText) {
      emitDelta(nextFull);
    }
    finalText = nextFull;
  };

  const handleJsonLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object") return;
      obj = parsed as Record<string, unknown>;
    } catch {
      plainStdoutFallback += `${line}\n`;
      return;
    }

    sawStructuredEvent = true;
    lastActivityAt = Date.now();

    // Capture session / thread ID across all 3 CLI protocols
    const sid =
      (typeof obj.session_id === "string" && obj.session_id) ||
      (typeof obj.sessionId === "string" && obj.sessionId) ||
      (typeof obj.sessionID === "string" && obj.sessionID) ||
      (typeof obj.thread_id === "string" && obj.thread_id) ||
      (typeof (obj.session as Record<string, unknown> | undefined)?.id === "string" &&
        String((obj.session as Record<string, unknown>).id));
    if (sid) capturedSessionId = sid;

    if (provider === "claude-cli") {
      if (obj.type === "stream_event" && obj.event && typeof obj.event === "object") {
        const ev = obj.event as Record<string, unknown>;
        const delta = ev.delta as Record<string, unknown> | undefined;
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          emitDelta(delta.text);
        } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
          opts.onStatus?.(isZh ? "Claude 正在深度思考…" : "Claude is thinking…");
        }
        return;
      }

      if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
        const msg = obj.message as Record<string, unknown>;
        const usage = msg.usage as Record<string, unknown> | undefined;
        if (usage && typeof usage.input_tokens === "number") {
          lastStepUsage = {
            freshInputTokens: usage.input_tokens + (Number(usage.cache_creation_input_tokens) || 0),
            cacheReadTokens: Number(usage.cache_read_input_tokens) || 0,
            outputTokens: Number(usage.output_tokens) || 0,
          };
        }
        const content = Array.isArray(msg.content) ? msg.content : [];
        const text = extractTextFromContentBlocks(content);
        if (text) emitFullTextDiff(text);
        for (const blk of content) {
          if (!blk || typeof blk !== "object") continue;
          const b = blk as Record<string, unknown>;
          if (b.type === "tool_use") {
            activeTools += 1;
            const callId = String(b.id || `claude_tool_${steps.length + 1}`);
            const name = String(b.name || "tool");
            const toolInput =
              b.input && typeof b.input === "object" && !Array.isArray(b.input)
                ? (b.input as Record<string, unknown>)
                : {};
            const cmdStr =
              typeof (toolInput.command || toolInput.cmd) === "string"
                ? String(toolInput.command || toolInput.cmd)
                : undefined;
            recordRawToolCall(callId, name, "in_progress", toolInput, cmdStr);
            upsertStep({
              id: `cli_${callId}`,
              title: isZh ? `调用工具 · ${name}` : `Tool · ${name}`,
              detail: b.input ? JSON.stringify(b.input).slice(0, 140) : undefined,
              state: "active",
              kind: "tool",
            });
          }
        }
        return;
      }

      if (obj.type === "user" && obj.message && typeof obj.message === "object") {
        const msg = obj.message as Record<string, unknown>;
        const content = Array.isArray(msg.content) ? msg.content : [];
        for (const blk of content) {
          if (!blk || typeof blk !== "object") continue;
          const b = blk as Record<string, unknown>;
          if (b.type === "tool_result" && b.tool_use_id) {
            activeTools = Math.max(0, activeTools - 1);
            const id = `cli_${String(b.tool_use_id)}`;
            const existing = stepMap.get(id);
            if (existing) {
              upsertStep({
                ...existing,
                state: b.is_error ? "error" : "done",
              });
            }
          }
        }
        return;
      }

      if (obj.type === "result") {
        if (typeof obj.result === "string" && obj.result) {
          emitFullTextDiff(obj.result);
        }
        const usage = obj.usage as Record<string, unknown> | undefined;
        if (usage) {
          inputTokens = Number(usage.input_tokens || 0) || inputTokens;
          outputTokens = Number(usage.output_tokens || 0) || outputTokens;
          cacheReadTokens = Number(usage.cache_read_input_tokens || 0) || cacheReadTokens;
          if (typeof usage.input_tokens === "number") {
            turnUsage = {
              freshInputTokens: usage.input_tokens + (Number(usage.cache_creation_input_tokens) || 0),
              cacheReadTokens: Number(usage.cache_read_input_tokens) || 0,
              outputTokens: Number(usage.output_tokens) || 0,
            };
          }
        }
        return;
      }
      return;
    }

    if (provider === "codex-cli") {
      const evType = String(obj.type || "");
      const item = obj.item as Record<string, unknown> | undefined;
      if (item && typeof item === "object") {
        const itemType = String(item.type || "");
        const itemId = String(item.id || `codex_${steps.length + 1}`);
        if (itemType === "agent_message" || itemType === "message") {
          const text =
            typeof item.text === "string"
              ? item.text
              : extractTextFromContentBlocks(item.content);
          if (text) emitFullTextDiff(text);
        } else if (itemType === "reasoning") {
          opts.onStatus?.(isZh ? "Codex 正在推理规划…" : "Codex is reasoning…");
        } else if (
          itemType === "command_execution" ||
          itemType === "mcp_tool_call" ||
          itemType === "file_change"
        ) {
          const done = evType === "item.completed" || item.status === "completed";
          const failed = item.status === "failed" || Boolean(item.exit_code && Number(item.exit_code) !== 0);
          if (evType === "item.started") activeTools += 1;
          if (done) activeTools = Math.max(0, activeTools - 1);
          const title =
            itemType === "command_execution"
              ? isZh
                ? "执行命令"
                : "Run command"
              : itemType === "file_change"
                ? isZh
                  ? "修改文件"
                  : "Edit file"
                : String(item.tool || item.name || "MCP Tool");
          const detail =
            typeof item.command === "string"
              ? item.command.slice(0, 140)
              : typeof item.path === "string"
                ? item.path
                : undefined;
          const changePaths = Array.isArray(item.changes)
            ? item.changes
                .map((c) =>
                  c && typeof c === "object" && typeof (c as Record<string, unknown>).path === "string"
                    ? String((c as Record<string, unknown>).path)
                    : "",
                )
                .filter(Boolean)
            : [];
          const codexToolName =
            itemType === "command_execution"
              ? "command_execution"
              : itemType === "file_change"
                ? "file_change"
                : String(item.tool || item.name || "mcp_tool");
          recordRawToolCall(
            itemId,
            codexToolName,
            done ? (failed ? "error" : "completed") : "in_progress",
            item,
            typeof item.command === "string" ? item.command : undefined,
            changePaths,
          );
          upsertStep({
            id: `cli_${itemId}`,
            title,
            detail,
            state: done ? (failed ? "error" : "done") : "active",
            kind: "tool",
          });
        }
      }
      if (evType === "turn.completed" && obj.usage && typeof obj.usage === "object") {
        const usage = obj.usage as Record<string, unknown>;
        inputTokens = Number(usage.input_tokens || 0) || inputTokens;
        outputTokens = Number(usage.output_tokens || 0) || outputTokens;
        cacheReadTokens = Number(usage.cached_input_tokens || 0) || cacheReadTokens;
        if (typeof usage.input_tokens === "number") {
          const cached = Math.min(inputTokens, cacheReadTokens);
          turnUsage = { freshInputTokens: inputTokens - cached, cacheReadTokens: cached, outputTokens };
        }
      }
      return;
    }

    // opencode-cli JSONL
    const evType = String(obj.type || "");
    const part = obj.part as Record<string, unknown> | undefined;
    if (evType === "text" || part?.type === "text") {
      const delta =
        (typeof obj.delta === "string" && obj.delta) ||
        (typeof part?.delta === "string" && part.delta) ||
        "";
      const text =
        (typeof obj.text === "string" && obj.text) ||
        (typeof part?.text === "string" && part.text) ||
        "";
      if (delta) emitDelta(delta);
      else if (text) emitFullTextDiff(text);
    } else if (evType === "tool_use" || part?.type === "tool") {
      const toolName = String(part?.tool || obj.tool || "tool");
      const callId = String(part?.callID || part?.id || obj.id || `oc_${steps.length + 1}`);
      const partState = part?.state as Record<string, unknown> | undefined;
      const status = String(partState?.status || "");
      const isDone = status === "completed" || status === "error";
      const prevStep = stepMap.get(`cli_${callId}`);
      if (!prevStep && !isDone) activeTools += 1;
      if (prevStep?.state === "active" && isDone) activeTools = Math.max(0, activeTools - 1);
      const inputCandidate = partState?.input ?? part?.input ?? obj.input;
      const rawInput =
        inputCandidate && typeof inputCandidate === "object" && !Array.isArray(inputCandidate)
          ? (inputCandidate as Record<string, unknown>)
          : {};
      const cmdStr =
        typeof (rawInput.command || rawInput.cmd) === "string"
          ? String(rawInput.command || rawInput.cmd)
          : undefined;
      recordRawToolCall(callId, toolName, status || "in_progress", rawInput, cmdStr);
      upsertStep({
        id: `cli_${callId}`,
        title: isZh ? `调用工具 · ${toolName}` : `Tool · ${toolName}`,
        state: status === "error" ? "error" : isDone ? "done" : "active",
        kind: "tool",
      });
    } else if (evType === "step_finish" && part?.tokens && typeof part.tokens === "object") {
      const tokens = part.tokens as Record<string, unknown>;
      inputTokens += Number(tokens.input || 0) || 0;
      outputTokens += Number(tokens.output || 0) || 0;
      const cache = tokens.cache as Record<string, unknown> | undefined;
      if (cache) cacheReadTokens += Number(cache.read || 0) || 0;
      lastStepUsage = {
        freshInputTokens: (Number(tokens.input) || 0) + (Number(cache?.write) || 0),
        cacheReadTokens: Number(cache?.read) || 0,
        outputTokens: Number(tokens.output) || 0,
      };
      turnUsage = {
        freshInputTokens: (turnUsage?.freshInputTokens ?? 0) + lastStepUsage.freshInputTokens,
        cacheReadTokens, outputTokens,
      };
    }
  };

  opts.onStatus?.(
    isZh
      ? `正在通过 ${label} 执行…`
      : `Running via ${label}…`,
  );

  return await new Promise<AgyCliRunResult>((resolve) => {
    const launch = resolvePlatformSpawn(binary, args);
    const child = spawn(launch.command, launch.args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      shell: launch.shell,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      windowsHide: true,
      env: {
        ...process.env,
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      },
    });

    const guardHandle = processGuard.register({
      roomId: opts.roomId || `adhoc_${provider}`,
      kind: "cli-child",
      detail: `${provider}:${opts.model || "default"}`,
      pid: child.pid,
      terminate: (reason) => {
        aborted = true;
        if (child.pid) {
          void killProcessTree(child.pid, {
            graceMs: reason.includes("force") ? 200 : 800,
          });
        }
      },
    });

    if (stdinText !== null) {
      try {
        child.stdin?.write(stdinText);
        child.stdin?.end();
      } catch {
        // ignore broken pipe on early exit
      }
    } else {
      child.stdin?.end();
    }

    let lineBuf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const l of lines) {
        handleJsonLine(l);
        watermark.add(l.length);
      }
      if (!timedOut && !aborted) {
        const completed = steps.filter((s) => s.kind === "tool" && s.state === "done").length;
        if (watermark.shouldRotate(activeTools, completed)) {
          timedOut = true;
          timeoutReason = "context_rollover";
          upsertStep({
            id: `context_rollover_${Date.now()}`,
            kind: "sop",
            title: isZh ? "回合内水位闸门 · 安全换段" : "In-turn watermark · safe rollover",
            detail: `~${watermark.estimateTokens()}/${watermark.limit} tokens · ${completed} tools`,
            state: "done",
          });
          if (child.pid) void killProcessTree(child.pid, { graceMs: 400 });
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf8");
      stderrBuf += s;
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    let settled = false;
    const finish = (code: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdogTimer);
      guardHandle.unregister();
      opts.signal?.removeEventListener("abort", onAbort);
      cleanupTempMcpConfig();

      if (lineBuf.trim()) handleJsonLine(lineBuf);

      const resolvedText = (finalText || streamedText || (!sawStructuredEvent ? plainStdoutFallback : "")).trim();
      const ok = !aborted && !timedOut && !errMsg && code === 0;
      const scopedSessionId = capturedSessionId
        ? wrapScopedSessionId(provider, capturedSessionId)
        : "";

      // Mark any trailing active steps finished
      for (const s of steps) {
        if (s.state === "active") {
          s.state = ok ? "done" : "error";
        }
      }

      resolve({
        ok,
        aborted,
        timedOut,
        timeoutReason,
        text: resolvedText,
        sessionId: scopedSessionId,
        resumed: Boolean(rawSessionId && capturedSessionId === rawSessionId),
        ttftMs,
        durationMs: Date.now() - startedAt,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        lastStepUsage,
        turnUsage,
        steps,
        ...(rawToolCalls.length > 0 ? { rawToolCalls } : {}),
        error: ok
          ? undefined
          : aborted
            ? isZh
              ? "已手动中止执行"
              : "Turn aborted by user"
            : timedOut
              ? timeoutReason === "context_rollover"
                ? isZh
                  ? `回合内上下文到达水位（约 ${watermark.estimateTokens()}/${watermark.limit} tokens），已安全换段`
                  : `In-turn context watermark reached; rolled over safely`
                : isZh
                ? `${label} 执行超时，已安全中止`
                : `${label} timed out`
              : errMsg ||
                stderrBuf.trim().slice(-320) ||
                `${label} exited with code ${code ?? -1}`,
      });
    };

    const onAbort = () => {
      aborted = true;
      if (child.pid) void killProcessTree(child.pid, { graceMs: 400 });
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    let lastProbeAt = 0;
    let lastProbeCpuSec = -1;
    let probeInFlight = false;
    const watchdogTimer = setInterval(() => {
      const now = Date.now();
      const elapsed = now - startedAt;
      const idle = now - lastActivityAt;
      const idleCap = activeTools > 0 ? timeouts.toolIdleTimeoutMs : timeouts.idleTimeoutMs;
      if (elapsed >= timeouts.maxTimeoutMs) {
        timedOut = true;
        timeoutReason = "max_wall_clock";
        if (child.pid) void killProcessTree(child.pid, { graceMs: 400 });
        return;
      }

      if (activeTools > 0 && child.pid && !probeInFlight && now - lastProbeAt >= 8_000) {
        lastProbeAt = now;
        probeInFlight = true;
        void probeProcessTreeActivity(child.pid)
          .then((act) => {
            if (settled || aborted || timedOut) return;
            const cpuMoved = lastProbeCpuSec >= 0 && act.totalCpuSeconds > lastProbeCpuSec + 0.05;
            if (act.totalCpuSeconds > lastProbeCpuSec) lastProbeCpuSec = act.totalCpuSeconds;
            if (act.descendantCount > 0 || cpuMoved) {
              lastActivityAt = Date.now();
              const names =
                act.descendantNames.length > 0 ? act.descendantNames.join(", ") : "child";
              opts.onStatus?.(
                isZh
                  ? `${label} 后台执行中 (${names} · CPU ${act.totalCpuPercent}%)…`
                  : `${label} running subprocess (${names} · CPU ${act.totalCpuPercent}%)…`,
              );
            }
          })
          .finally(() => {
            probeInFlight = false;
          });
      }

      if (idle >= idleCap) {
        timedOut = true;
        timeoutReason = activeTools > 0 ? "tool_idle" : "idle";
        if (child.pid) void killProcessTree(child.pid, { graceMs: 400 });
      }
    }, 1000);
    watchdogTimer.unref();

    child.on("error", (err) => {
      finish(-1, err.message);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}
