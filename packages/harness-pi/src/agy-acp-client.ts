import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExecutionStep, InteractivePromptPayload } from "@chat-sop/sop-kernel";
import {
  createAgyUsageTracker,
  formatToolTitle,
  isBenignToolProbeMiss,
  resolveTurnTimeouts,
  type AgyCliRunOptions,
  type AgyCliRunResult,
  type RawAgyToolCallEvent,
} from "./gemini-cli.js";
import {
  killProcessTree,
  probeProcessTreeActivity,
  processGuard,
  reapRunawaySearchDescendants,
  resolvePlatformSpawn,
} from "./process-guard.js";
import {
  formatInteractivePromptFallbackText,
  interactivePromptSignature,
  isInteractivePromptToolName,
  normalizeInteractivePromptPayload,
} from "./interactive-prompt-parser.js";
import { isPlanToolName, normalizePlanPayload, planSignature } from "./plan-parser.js";
import { TurnProgressMonitor } from "./turn-progress-monitor.js";
import { InTurnWatermark, payloadChars } from "./turn-watermark.js";

interface PendingRpc {
  method: string;
  resolve: (val: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

type SessionUpdateHandler = (update: Record<string, any>) => void;
type PermissionRpcHandler = (
  params: Record<string, any>,
) => Promise<{ optionId: string }>;

const IDLE_SHUTDOWN_MS = Math.max(
  15_000,
  Number(process.env.TEDCUB_ACP_IDLE_SHUTDOWN_MS || 75_000) || 75_000,
);
const MAX_IDLE_DAEMONS = Math.max(
  0,
  Number.isFinite(Number(process.env.TEDCUB_ACP_MAX_IDLE_DAEMONS))
    ? Number(process.env.TEDCUB_ACP_MAX_IDLE_DAEMONS)
    : 1,
);
const HOST_RULE_FILE_RE = /^(?:gemini|agents)\.md(?:\..+)?$/i;

const TEDCUB_ISOLATED_GEMINI_MD = [
  "# Tedcub Runtime Language, Tool-Routing & SOP Memory Policy",
  "- Language & Persona: Always match the user's language (English for English, Simplified Chinese for Chinese, etc.) and follow Tedcub's turn-level partner persona. Never let background SOP notes override the user's language unless explicitly requested.",
  "- Zero-Blind-Scan Path Discipline: Check the injected SOP hub `mounts` absolute paths, `hot-context` working focus, and `tedcub-memory` MCP tools FIRST before running broad disk `find`/`ls` scans. Always pass **absolute paths** to file read/write/edit tools.",
  "- Secrets & Self-Inspection Discipline: NEVER read, cat, or grep `**/.env` files directly (blocked by policy firewall); inspect Tedcub runtime state via HTTP APIs (`/api/health`, `/api/context-config`, `/api/diagnostics/traces`) or source/SQLite.",
  "- Exact MCP Invocation Discipline: Every `tedcub-memory` tool (`tedcub_get_hot_context`, `tedcub_query_chat_dataset`, `tedcub_search_chat_history`, `tedcub_register_asset`, `tedcub_append_trail`, `tedcub_sop_backprop`, `tedcub_update_sop_state`, `tedcub_schedule`) MUST be invoked via `call_mcp_tool` with `ServerName: \"tedcub-memory\"` and `ToolName: \"...\"` — NEVER call them as bare top-level tool names. For `agentlimb` browser automation: there is NO `click`, `type`, `scroll`, or `screenshot` tool — ALWAYS use `computer` (with `action` + `ref`/`selector`/`coordinate`, passing numeric `ref` like `109` rather than `\"ref=109\"`), `form_input`, or `browser_batch`, ALWAYS call `tabs_context` with NO browser filter first to inspect connected authorized browsers instead of guessing old browser names, keep `javascript_eval` scripts short and non-blocking (never put long polling/sleep loops inside `javascript_eval`), and verify DOM readiness before `upload_file`. For `cua-driver` GUI automation: `get_accessibility_tree` is DEPRECATED — start with `list_windows` -> `get_window_state({ pid, window_id })` to obtain `element_token` (`\"<snapshot_id>:<row>\"`), pass `element_token` (NEVER `element`) to `click`/`set_value`/`type_text`, pass `amount` (NEVER `distance`) to `scroll`, keep default `action: \"press\"` (avoid `\"open\"` unless listed), read `<appDataDir>/mcp/cua-driver/<tool>.json` or call `cua-driver:get_guide` instead of `read_file` on `cua-driver/SKILL.md`, and NEVER fall back to `cua-driver:set_value` for Chrome web forms (use `agentlimb`). If `edit_file` fails to match twice on the same file, re-read the target lines before editing again.",
  "- Trails [x] Skip-Not-Abort Discipline: A `[x]` entry in `trails.log` is a per-item guardrail telling you NOT to touch that specific forbidden platform/target automatically (and often gives a workaround in its note). If one subtask hits a `[x]` guardrail or a single tool call is denied, simply **skip that item or apply the documented workaround** and continue finishing all remaining tasks — NEVER abort the whole mission.",
  "- Complete Tool Loops: When navigating or opening any web page, complete the read/inspect step (`read_page` / extract content) before answering; never stop after only opening a tab.",
  "- Native Collaboration Hygiene: Inside Tedcub chats, never spawn rogue hidden `define_subagent` loops; collaborate cleanly within Tedcub's own conversation and squad flow.",
  "- Long-Running Background Handoff & Self-Check Timer: For heavy renders, builds, or batch jobs likely to exceed ~2 min (e.g. 5 min to 4 hours), NEVER block a single turn in foreground wait, `sleep`, `javascript_eval`/`wait` polling loops, or `agy`'s internal `schedule` tool (which stalls ACP and triggers the idle timeout). Instead: (1) launch it truly detached with `node \"$TEDCUB_DETACH_SCRIPT\" --log <abs-log> --cwd <abs-dir> -- <cmd> [args...]` (prints `{pid, logPath}` and appends the `__TEDCUB_EXIT:<code>__` sentinel when done). NEVER use plain `nohup <cmd> &` / `setsid` (macOS has no `setsid`; plain background jobs share the agent process group and are killed when the command or the idle agent daemon exits ~75s later, leaving logs without an exit marker); (2) call `call_mcp_tool(ServerName=\"tedcub-memory\", ToolName=\"tedcub_schedule\")` with `purpose=\"self_check\"`, `mode=\"execute\"`, `kind=\"once\"`, `pid`, `logPath`, `attempt=1` and smart ETA delay (`60–180s` on attempt 1 to catch early crashes & measure speed; on follow-up hops inspect `ps -p <pid>` + `tail <log>`, report immediately if done/failed, or re-schedule with `clamp(ETA*0.65, 60, 600)` and `attempt+1`, default up to 24 hops covering ~4h); when deferred by the host traffic light (busy heavy/scan slot), pass `waitForResource=\"heavy\"` (or `\"scan\"`) with `delaySeconds=120` so you wake up immediately as soon as the slot frees; (3) briefly inform the user and end the turn cleanly so the room stays responsive.",
  "- Host Resource & Search Hygiene: Prefer `rg` or targeted subdirectories over broad recursive `grep -rn`/`find`; whenever a background `run_command` is superseded or takes too long, terminate it via `manage_task(kill)` instead of abandoning it; never launch parallel heavy video renders or native builds beyond host capacity (Tedcub's backend traffic-light gate serializes heavy slots and injects live tail alerts when busy).",
  "- Self-Iteration Safety (when editing Tedcub's own source): You run INSIDE Tedcub. NEVER `pkill`/`killall`/`kill` Tedcub or its node core, never `open -a Tedcub`/relaunch or replace `/Applications/Tedcub.app` yourself — that kills your own turn mid-way. After backend (`packages/*/src`) edits pass typecheck + the matching `npm run test:*` gate, call `call_mcp_tool(ServerName=\"tedcub-memory\", ToolName=\"tedcub_restart_core\")`: it pre-builds the server bundle (refuses on build errors so the app can never brick) and restarts the core only after every room is idle; then give your final summary and end the turn (do not wait or poll). Frontend-only edits just need `npm run build:web` + the user reloading. Rebuilding/reinstalling `Tedcub.app` (Swift shell changes) must be built detached and handed to the user to quit & reopen.",
  "- Stigmergic SOP Memory Writeback: When discovering a hard block (`x`), cooldown (`~`), precondition (`!`), or verified operational pitfall, persist it via `call_mcp_tool(ServerName=\"tedcub-memory\", ToolName=\"tedcub_append_trail\" | \"tedcub_sop_backprop\")`. When locating core files/scripts or confirming key decisions, persist them via `call_mcp_tool(ServerName=\"tedcub-memory\", ToolName=\"tedcub_register_asset\" | \"tedcub_update_sop_state\")` so future sessions gain compound speed.",
  "- User-Facing Scheduled Tasks: For user-requested reminders, dated memos, or recurring jobs, call `call_mcp_tool(ServerName=\"tedcub-memory\", ToolName=\"tedcub_schedule\")` with `purpose=\"user_task\"` (`mode=\"notify\"` for zero-token reminders, `mode=\"execute\"` to wake the partner); never call `tedcub_schedule` unnecessarily in casual chat.",
  "",
].join("\n");

export function extractRawPathsFromToolInput(
  rawInput: Record<string, unknown>,
  command?: string,
  cwd?: string,
): string[] {
  const out = new Set<string>();
  const baseCwd = cwd && path.isAbsolute(cwd) ? cwd : undefined;
  const homeDirResolved = path.resolve(os.homedir());
  const MALFORMED_PATH_RE = /[*?<>|;`${}()[\]"'\r\n]|%0?\d+[dsx]|\\$/;
  const NON_PROJECT_PSEUDO_PATH_RE =
    /^\/(?:dev|etc|proc|sys|api|v[12]|oauth|graphql)(?:\/|$)|^\/(?:Users|home)\/?$/i;

  const resolveCandidate = (raw: string, requireExistingIfRelative = false): string | null => {
    const trimmed = raw.trim().replace(/[,;:]+$/, "");
    if (!trimmed || MALFORMED_PATH_RE.test(trimmed)) return null;
    if (trimmed.startsWith("~/")) {
      const expanded = path.resolve(path.join(homeDirResolved, trimmed.slice(2)));
      return expanded === homeDirResolved ? null : expanded;
    }
    if (path.isAbsolute(trimmed)) {
      if (
        trimmed.length <= 3 ||
        trimmed.startsWith("/usr/bin") ||
        NON_PROJECT_PSEUDO_PATH_RE.test(trimmed)
      ) {
        return null;
      }
      const resolved = path.resolve(trimmed);
      return resolved === homeDirResolved ? null : resolved;
    }
    if (baseCwd && (/\.(?:py|sh|mjs|cjs|ts|js|rb|md|yaml|yml|json)$/i.test(trimmed) || trimmed.includes("/"))) {
      const candidate = path.resolve(baseCwd, trimmed);
      if (!requireExistingIfRelative || fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  };

  const pathKeys = [
    "AbsolutePath",
    "Path",
    "path",
    "TargetFile",
    "file",
    "filePath",
    "DirectoryPath",
    "SearchPath",
    "Uri",
    "cwd",
  ];
  for (const key of pathKeys) {
    const val = rawInput[key];
    if (typeof val === "string" && val.trim()) {
      const resolved = resolveCandidate(val, false);
      if (resolved) out.add(resolved);
    }
  }
  if (Array.isArray(rawInput.paths)) {
    for (const item of rawInput.paths) {
      if (typeof item === "string" && item.trim()) {
        const resolved = resolveCandidate(item, false);
        if (resolved) out.add(resolved);
      }
    }
  }
  // Extract quoted paths (supporting spaces & CJK folder names like "/workspace/sop 规范/check.py")
  // as well as unquoted absolute/relative script paths in shell commands.
  if (command) {
    for (const qm of command.matchAll(/["']([^"'\r\n]{2,320})["']/g)) {
      const inner = qm[1]?.trim() || "";
      if (
        inner.startsWith("/") ||
        inner.startsWith("~/") ||
        /\.(?:py|sh|mjs|cjs|ts|js|rb|md|yaml|yml)$/i.test(inner)
      ) {
        const resolved = resolveCandidate(inner, !path.isAbsolute(inner) && !inner.startsWith("~/"));
        if (resolved) out.add(resolved);
      }
    }
    const strippedQuotes = command.replace(/["'][^"'\r\n]*["']/g, " ");
    for (const tok of strippedQuotes.split(/\s+/)) {
      const cleanTok = tok.replace(/^[\s"'=(]+/, "").replace(/[),;:]+$/, "");
      if (!cleanTok) continue;
      if (cleanTok.startsWith("/") || cleanTok.startsWith("~/")) {
        const resolved = resolveCandidate(cleanTok, false);
        if (resolved) out.add(resolved);
      } else if (/\.(?:py|sh|mjs|cjs|ts|js|rb|md)$/i.test(cleanTok)) {
        const resolved = resolveCandidate(cleanTok, true);
        if (resolved) out.add(resolved);
      }
    }
  }
  return Array.from(out);
}

function isRealAgyBinary(bin: string): boolean {
  const base = path.basename(bin || "").toLowerCase();
  return base === "agy" || base === "agy.exe";
}

/**
 * Prepares an isolated `--gemini-dir` for `agy acp` so host global rules (`~/.gemini/GEMINI.md`,
 * which may hard-lock a single language or persona) never hijack Tedcub's own turn-level language
 * and partner persona — while preserving auth, MCP servers, plugins, skills, and session storage
 * by symlinking non-rule entries from `~/.gemini`.
 *
 * Set `CHAT_SOP_AGY_INHERIT_GLOBAL_RULES=1` to opt out and inherit host `~/.gemini/GEMINI.md`.
 */
export function prepareIsolatedAgyGeminiDir(options?: {
  sourceGeminiDir?: string;
  targetDir?: string;
}): string | null {
  if (process.env.CHAT_SOP_AGY_INHERIT_GLOBAL_RULES === "1") {
    return null;
  }
  const home = os.homedir();
  const sourceDir = options?.sourceGeminiDir || path.join(home, ".gemini");
  // If user has never initialized ~/.gemini yet, let agy initialize ~/.gemini normally on first run
  if (!fs.existsSync(sourceDir)) {
    return null;
  }

  const preferredTarget =
    options?.targetDir ||
    process.env.CHAT_SOP_AGY_GEMINI_DIR?.trim() ||
    path.join(home, ".tedcub", "agy-gemini");

  let targetDir = preferredTarget;
  try {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = path.join(os.tmpdir(), "tedcub-agy-gemini");
    try {
      fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    } catch {
      return null;
    }
  }

  try {
    const srcEntries = fs.readdirSync(sourceDir);
    const keepNames = new Set<string>(["GEMINI.md"]);

    for (const name of srcEntries) {
      if (HOST_RULE_FILE_RE.test(name)) continue;
      keepNames.add(name);
      const srcPath = path.join(sourceDir, name);
      const dstPath = path.join(targetDir, name);

      let srcStat: fs.Stats;
      try {
        srcStat = fs.statSync(srcPath);
      } catch {
        continue;
      }

      let alreadyLinked = false;
      try {
        const dstLstat = fs.lstatSync(dstPath);
        if (dstLstat.isSymbolicLink()) {
          const existingTarget = fs.readlinkSync(dstPath);
          if (path.resolve(targetDir, existingTarget) === path.resolve(srcPath)) {
            alreadyLinked = true;
          }
        }
        if (!alreadyLinked) {
          fs.rmSync(dstPath, { recursive: true, force: true });
        }
      } catch {
        // dst does not exist yet
      }

      if (!alreadyLinked) {
        const linkType = srcStat.isDirectory()
          ? process.platform === "win32"
            ? "junction"
            : "dir"
          : "file";
        try {
          fs.symlinkSync(srcPath, dstPath, linkType);
        } catch {
          // On Windows without symlink privileges, fall back to copying small config files
          if (srcStat.isFile() && srcStat.size <= 512 * 1024) {
            try {
              fs.copyFileSync(srcPath, dstPath);
            } catch {
              // ignore non-critical file
            }
          }
        }
      }
    }

    // Clean up stale entries that disappeared from ~/.gemini
    for (const existingName of fs.readdirSync(targetDir)) {
      if (!keepNames.has(existingName)) {
        try {
          fs.rmSync(path.join(targetDir, existingName), { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    const isolatedRulesPath = path.join(targetDir, "GEMINI.md");
    const currentRules = fs.existsSync(isolatedRulesPath)
      ? fs.readFileSync(isolatedRulesPath, "utf8")
      : "";
    if (currentRules !== TEDCUB_ISOLATED_GEMINI_MD) {
      fs.writeFileSync(isolatedRulesPath, TEDCUB_ISOLATED_GEMINI_MD, "utf8");
    }

    return targetDir;
  } catch {
    return null;
  }
}

function formatToolDetail(
  toolName: string,
  args?: Record<string, any>,
  fallbackTitle?: string,
): string | undefined {
  if (args && typeof args === "object") {
    const cmd = args.CommandLine || args.command || args.cmd;
    if (typeof cmd === "string" && cmd.trim()) {
      return cmd.trim().slice(0, 140);
    }
    const filePath =
      args.AbsolutePath ||
      args.Path ||
      args.TargetFile ||
      args.DirectoryPath ||
      args.SearchPath;
    if (typeof filePath === "string" && filePath.trim()) {
      const parts = filePath.split(/[\\/]/).filter(Boolean);
      return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : filePath;
    }
    const query = args.Query || args.query || args.Pattern || args.url || args.Url;
    if (typeof query === "string" && query.trim()) {
      return query.trim().slice(0, 120);
    }
    const mcpTool = args.ToolName || args.ServerName;
    const isScheduleTool =
      /tedcub_schedule/i.test(toolName) || /tedcub_schedule/i.test(String(args.ToolName || ""));
    if (isScheduleTool) {
      const schedArgs =
        args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
          ? (args.Arguments as Record<string, unknown>)
          : args;
      const isSelfCheck = schedArgs.purpose === "self_check";
      const schedTitle = typeof schedArgs.title === "string" ? schedArgs.title.trim() : "";
      const delaySec =
        typeof schedArgs.delaySeconds === "number" && Number.isFinite(schedArgs.delaySeconds)
          ? Math.round(schedArgs.delaySeconds)
          : undefined;
      const delayLabel = delaySec
        ? delaySec >= 60
          ? ` · ${Math.round(delaySec / 60)}分钟后`
          : ` · ${delaySec}秒后`
        : "";
      if (isSelfCheck) {
        return `后台复查${schedTitle ? ` · ${schedTitle}` : ""}${delayLabel}`.slice(0, 120);
      }
      return `tedcub-memory:tedcub_schedule${schedTitle ? ` · ${schedTitle}` : ""}${delayLabel}`.slice(
        0,
        120,
      );
    }
    if (typeof mcpTool === "string" && mcpTool.trim()) {
      const base = `${args.ServerName ? `${args.ServerName}:` : ""}${args.ToolName || ""}`;
      let mcpArgs: Record<string, unknown> | undefined;
      if (args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)) {
        mcpArgs = args.Arguments as Record<string, unknown>;
      } else if (typeof args.Arguments === "string" && args.Arguments.trim().startsWith("{")) {
        try {
          const parsed = JSON.parse(args.Arguments);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            mcpArgs = parsed as Record<string, unknown>;
          }
        } catch {
          // ignore malformed JSON string
        }
      }
      if (!mcpArgs) return base;
      const hints: string[] = [];
      if (typeof mcpArgs.action === "string" && mcpArgs.action.trim()) {
        hints.push(mcpArgs.action.trim());
      }
      if (typeof mcpArgs.tabId === "number" || typeof mcpArgs.tabId === "string") {
        const tid = String(mcpArgs.tabId).trim();
        if (tid) hints.push(`tab ${tid}`);
      }
      if (typeof mcpArgs.browser === "string" && mcpArgs.browser.trim()) {
        hints.push(mcpArgs.browser.trim().slice(0, 28));
      }
      if (typeof mcpArgs.ref === "number" || typeof mcpArgs.ref === "string") {
        const r = String(mcpArgs.ref).trim();
        if (r) hints.push(r.startsWith("ref=") ? r : `ref=${r}`);
      } else if (typeof mcpArgs.elementId === "string" && mcpArgs.elementId.trim()) {
        hints.push(mcpArgs.elementId.trim().slice(0, 24));
      } else if (typeof mcpArgs.selector === "string" && mcpArgs.selector.trim()) {
        hints.push(mcpArgs.selector.trim().slice(0, 28));
      } else if (typeof mcpArgs.app === "string" && mcpArgs.app.trim()) {
        hints.push(mcpArgs.app.trim().slice(0, 24));
      }
      return hints.length > 0 ? `${base} (${hints.join(", ")})`.slice(0, 120) : base;
    }
  }
  if (typeof fallbackTitle === "string" && fallbackTitle.trim()) {
    return fallbackTitle.trim().slice(0, 140);
  }
  return toolName || undefined;
}

function tailWindow(text: string, maxLen = 3200): string {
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

function extractToolPreviewText(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || value == null) return undefined;
  if (typeof value === "string") {
    const clean = value.replace(/\r\n/g, "\n").trim();
    return clean || undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          return (
            extractToolPreviewText(obj.content, depth + 1) ||
            extractToolPreviewText(obj.text, depth + 1) ||
            extractToolPreviewText(obj.error, depth + 1) ||
            extractToolPreviewText(obj.message, depth + 1) ||
            extractToolPreviewText(item, depth + 1)
          );
        }
        return extractToolPreviewText(item, depth + 1);
      })
      .filter((s): s is string => Boolean(s));
    const joined = parts.join("\n").trim();
    return joined || undefined;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const preferred =
      extractToolPreviewText(obj.error, depth + 1) ||
      extractToolPreviewText(obj.message, depth + 1) ||
      extractToolPreviewText(obj.reason, depth + 1) ||
      extractToolPreviewText(obj.text, depth + 1) ||
      extractToolPreviewText(obj.content, depth + 1) ||
      extractToolPreviewText(obj.output, depth + 1) ||
      extractToolPreviewText(obj.result, depth + 1);
    if (preferred) return preferred;
    try {
      const keys = Object.keys(obj);
      if (keys.length === 0) return undefined;
      const serialized = JSON.stringify(obj);
      return serialized && serialized !== "{}" ? serialized : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function extractToolOutputPreview(update: Record<string, any>): string | undefined {
  const candidates = [
    update.rawOutput,
    update.output,
    update.error,
    update.content,
    update.result,
    update._meta?.error,
    update.statusMessage,
    update.message,
    update.reason,
  ];
  for (const candidate of candidates) {
    const text = extractToolPreviewText(candidate);
    if (text) {
      return text.length > 420 ? `${text.slice(0, 420)}\n…` : text;
    }
  }
  return undefined;
}

class WarmAgyAcpDaemon {
  readonly bin: string;
  readonly scopeKey: string;
  readonly roomId: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private initPromise: Promise<void> | null = null;
  private reqId = 1;
  private stdoutBuf = "";
  private stderrTail = "";
  private pending = new Map<number, PendingRpc>();
  private sessionHandlers = new Map<string, SessionUpdateHandler>();
  private permissionHandlers = new Map<string, PermissionRpcHandler>();
  private activeTurns = 0;
  private lastActiveAt = Date.now();
  private tainted = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private guardHandle: {
    id: string;
    update: (patch: { pid?: number; pgid?: number; sessionId?: string; detail?: string }) => void;
    unregister: () => void;
  } | null = null;
  private cancelKillEscalation: (() => void) | null = null;

  constructor(bin: string, scopeKey: string, roomId: string) {
    this.bin = bin;
    this.scopeKey = scopeKey;
    this.roomId = roomId;
  }

  isIdle(): boolean {
    return this.activeTurns === 0;
  }

  getLastActiveAt(): number {
    return this.lastActiveAt;
  }

  getPid(): number | undefined {
    return this.child?.pid;
  }

  private scheduleIdleShutdown(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.activeTurns > 0 || !this.child) return;
    this.idleTimer = setTimeout(() => {
      if (this.activeTurns === 0) {
        this.dispose(false);
      }
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref();
  }

  private cancelIdleShutdown(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  async ensureReady(): Promise<void> {
    if (this.child && !this.child.killed && this.child.exitCode === null && this.initPromise) {
      return this.initPromise;
    }

    this.dispose(false, false);
    daemonByKey.set(this.scopeKey, this);
    this.initPromise = this.boot();
    try {
      await this.initPromise;
    } catch (err) {
      this.dispose(true, true);
      throw err;
    }
  }

  private async boot(): Promise<void> {
    // Reclaim older idle daemons (and their 3 MCP sub-processes) before spawning a new daemon
    evictExcessIdleDaemons(Math.max(0, MAX_IDLE_DAEMONS - 1), this.scopeKey);
    const detached = process.platform !== "win32";
    const acpArgs = ["acp"];
    if (isRealAgyBinary(this.bin)) {
      const isolatedGeminiDir = prepareIsolatedAgyGeminiDir();
      if (isolatedGeminiDir) {
        acpArgs.push("--gemini-dir", isolatedGeminiDir);
      }
    }
    const acpLaunch = resolvePlatformSpawn(this.bin, acpArgs);
    const child = spawn(acpLaunch.command, acpLaunch.args, {
      cwd: os.homedir(),
      detached,
      shell: acpLaunch.shell,
      windowsVerbatimArguments: acpLaunch.windowsVerbatimArguments,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        NO_COLOR: "1",
        ...(this.roomId ? { TEDCUB_ROOM_ID: this.roomId } : {}),
      },
    });
    this.child = child;
    this.stdoutBuf = "";
    this.stderrTail = "";
    this.lastActiveAt = Date.now();

    // Prevent async EPIPE / broken-pipe crashes when a room is killed right after `session/cancel`
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    this.guardHandle?.unregister();
    this.guardHandle = processGuard.register({
      roomId: this.roomId,
      kind: "acp-daemon",
      pid: child.pid,
      pgid: detached ? child.pid : undefined,
      detail: this.scopeKey,
      terminate: (_reason, force) => {
        this.dispose(Boolean(force));
      },
    });

    child.stdout.on("data", (buf: Buffer) => {
      this.stdoutBuf += buf.toString("utf8");
      const lines = this.stdoutBuf.split("\n");
      this.stdoutBuf = lines.pop() || "";
      for (const line of lines) {
        this.handleLine(line);
      }
    });

    child.stderr.on("data", (buf: Buffer) => {
      const chunk = buf.toString("utf8");
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-1200);
    });

    child.on("error", (err) => {
      this.failAllPending(new Error(`agy acp process error: ${err.message}`));
      if (this.child === child) {
        this.child = null;
        this.initPromise = null;
        this.cancelKillEscalation?.();
        this.cancelKillEscalation = null;
        this.guardHandle?.unregister();
        this.guardHandle = null;
      }
    });

    child.on("close", (code) => {
      const reason = this.stderrTail.trim()
        ? `agy acp exited (${code}): ${this.stderrTail.trim().slice(-240)}`
        : `agy acp exited with code ${code}`;
      this.failAllPending(new Error(reason));
      if (this.child === child) {
        this.child = null;
        this.initPromise = null;
        this.cancelKillEscalation?.();
        this.cancelKillEscalation = null;
        this.guardHandle?.unregister();
        this.guardHandle = null;
        if (daemonByKey.get(this.scopeKey) === this) {
          daemonByKey.delete(this.scopeKey);
        }
      }
    });

    await this.call(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "tedcub", version: "0.9.5" },
      },
      20_000,
    );
  }

  private failAllPending(err: Error): void {
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (
      !this.child ||
      this.child.killed ||
      this.child.exitCode !== null ||
      this.child.stdin.destroyed ||
      !this.child.stdin.writable
    ) {
      throw new Error("agy acp daemon is not running");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) return;
    let obj: Record<string, any>;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }

    // 1. Response to a client->server RPC request
    if (typeof obj.id === "number" && !obj.method && this.pending.has(obj.id)) {
      const p = this.pending.get(obj.id)!;
      this.pending.delete(obj.id);
      clearTimeout(p.timer);
      if (obj.error) {
        const msg =
          typeof obj.error?.message === "string"
            ? obj.error.message
            : JSON.stringify(obj.error);
        p.reject(new Error(`${p.method}: ${msg}`));
      } else {
        p.resolve(obj.result);
      }
      return;
    }

    // 2. Server->client permission request: delegate to unified HarnessAuthManager via session handler
    if (obj.method === "session/request_permission" && obj.id !== undefined) {
      const rpcId = obj.id;
      const params = (obj.params && typeof obj.params === "object" ? obj.params : {}) as Record<
        string,
        any
      >;
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const options = Array.isArray(params.options) ? params.options : [];
      const rejectOpt =
        options.find((o: any) =>
          /reject|deny|cancel/i.test(String(o?.kind || o?.optionId || "")),
        ) || options[options.length - 1];
      const fallbackRejectId =
        typeof rejectOpt?.optionId === "string" ? rejectOpt.optionId : "reject_once";

      const replyOption = (optionId: string) => {
        try {
          this.writeJson({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              outcome: {
                outcome: "selected",
                optionId,
              },
            },
          });
        } catch {
          // ignore if process already closing
        }
      };

      const permHandler = sessionId ? this.permissionHandlers.get(sessionId) : undefined;
      if (!permHandler) {
        replyOption(fallbackRejectId);
        return;
      }

      permHandler(params)
        .then((res) => replyOption(res?.optionId || fallbackRejectId))
        .catch(() => replyOption(fallbackRejectId));
      return;
    }

    // 3. Server->client streaming session/update notification
    if (obj.method === "session/update") {
      const sessionId = obj.params?.sessionId;
      const update = obj.params?.update;
      if (typeof sessionId === "string" && update && typeof update === "object") {
        const handler = this.sessionHandlers.get(sessionId);
        handler?.(update);
      }
    }
  }

  call<T = any>(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.reqId++;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`ACP RPC timeout (${method}, ${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.writeJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    try {
      this.writeJson({ jsonrpc: "2.0", method, params });
    } catch {
      // ignore
    }
  }

  beginTurn(): void {
    this.activeTurns += 1;
    this.lastActiveAt = Date.now();
    this.cancelIdleShutdown();
  }

  markTainted(): void {
    this.tainted = true;
  }

  endTurn(): void {
    this.activeTurns = Math.max(0, this.activeTurns - 1);
    this.lastActiveAt = Date.now();
    if (this.activeTurns === 0 && this.tainted) {
      this.dispose(true);
      return;
    }
    this.scheduleIdleShutdown();
    evictExcessIdleDaemons();
  }

  registerSessionHandler(sessionId: string, handler: SessionUpdateHandler): () => void {
    this.sessionHandlers.set(sessionId, handler);
    this.guardHandle?.update({ sessionId });
    return () => {
      if (this.sessionHandlers.get(sessionId) === handler) {
        this.sessionHandlers.delete(sessionId);
      }
    };
  }

  registerPermissionHandler(sessionId: string, handler: PermissionRpcHandler): () => void {
    this.permissionHandlers.set(sessionId, handler);
    return () => {
      if (this.permissionHandlers.get(sessionId) === handler) {
        this.permissionHandlers.delete(sessionId);
      }
    };
  }

  dispose(force = false, removeFromRegistry = true): void {
    this.tainted = false;
    this.cancelIdleShutdown();
    this.failAllPending(new Error("agy acp daemon disposed"));
    this.sessionHandlers.clear();
    this.permissionHandlers.clear();
    this.guardHandle?.unregister();
    this.guardHandle = null;
    if (removeFromRegistry && daemonByKey.get(this.scopeKey) === this) {
      daemonByKey.delete(this.scopeKey);
    }
    if (this.child) {
      const c = this.child;
      const pid = c.pid;
      this.child = null;
      this.initPromise = null;
      try {
        c.stdin.end();
      } catch {
        // ignore
      }
      this.cancelKillEscalation?.();
      if (pid) {
        const res = killProcessTree(pid, {
          graceMs: force ? 250 : 1_500,
          detached: process.platform !== "win32",
        });
        this.cancelKillEscalation = res.cancelEscalation;
      } else {
        try {
          c.kill(force ? "SIGKILL" : "SIGTERM");
        } catch {
          // ignore
        }
      }
      try {
        c.unref();
      } catch {
        // ignore
      }
    }
  }
}

const daemonByKey = new Map<string, WarmAgyAcpDaemon>();

function evictExcessIdleDaemons(maxKeep = MAX_IDLE_DAEMONS, excludeScopeKey?: string): void {
  const idleDaemons = Array.from(daemonByKey.values())
    .filter((d) => d.scopeKey !== excludeScopeKey && d.isIdle() && d.getPid() !== undefined)
    .sort((a, b) => a.getLastActiveAt() - b.getLastActiveAt());
  while (idleDaemons.length > maxKeep) {
    const victim = idleDaemons.shift();
    victim?.dispose(false);
  }
}

function getDaemon(bin: string, roomId?: string, daemonScopeKey?: string): WarmAgyAcpDaemon {
  const effectiveRoomId = roomId || "__shared__";
  const scopeKey = daemonScopeKey
    ? `${bin}::${daemonScopeKey}`
    : roomId
      ? `${bin}::${roomId}`
      : `${bin}::__shared__`;
  let daemon = daemonByKey.get(scopeKey);
  if (!daemon) {
    daemon = new WarmAgyAcpDaemon(bin, scopeKey, effectiveRoomId);
    daemonByKey.set(scopeKey, daemon);
  }
  return daemon;
}

/**
 * Immediately disposes and kills all `agy acp` daemons owned by the given roomId
 * without affecting any other active rooms.
 */
export function disposeAgyAcpDaemonForRoom(roomId: string, force = true): number {
  let count = 0;
  for (const d of Array.from(daemonByKey.values())) {
    if (d.roomId === roomId) {
      d.dispose(force);
      count += 1;
    }
  }
  return count;
}

export function disposeIdleAgyAcpDaemons(force = false): number {
  let count = 0;
  for (const d of Array.from(daemonByKey.values())) {
    if (d.isIdle() && d.getPid() !== undefined) {
      d.dispose(force);
      count += 1;
    }
  }
  return count;
}

export function disposeAgyAcpDaemons(force = true): void {
  for (const d of Array.from(daemonByKey.values())) {
    d.dispose(force);
  }
  daemonByKey.clear();
}

export interface AcpRunOutcome {
  /** True only when ACP itself failed before a session could start, signaling safe fallback to stream-json. */
  fallbackRecommended?: boolean;
  result: AgyCliRunResult;
}

/**
 * Executes one turn over Antigravity's native ACP JSON-RPC stdio server (`agy acp`).
 * Streams live `agent_thought_chunk` thinking text, `tool_call`/`tool_call_update`,
 * and `agent_message_chunk` replies with ~18ms warm session startup and KV-cache resume.
 */
export async function runAgyAcpTurn(
  bin: string,
  opts: AgyCliRunOptions,
): Promise<AcpRunOutcome> {
  const startedAt = Date.now();
  const resumed = Boolean(opts.existingSessionId);
  const cwd = opts.cwd || os.homedir();
  const { idleTimeoutMs, toolIdleTimeoutMs, maxTimeoutMs } = resolveTurnTimeouts(opts);

  if (opts.signal?.aborted) {
    return {
      result: {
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
      },
    };
  }

  const daemon = getDaemon(bin, opts.roomId, opts.daemonScopeKey);
  daemon.beginTurn();

  const stepsMap = new Map<string, ExecutionStep>();
  const stepStartTimes = new Map<string, number>();
  const thinkingBuffers = new Map<string, string>();
  let fullText = "";
  let ttftMs: number | null = null;
  let conversationId = opts.existingSessionId || "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  const usageTracker = createAgyUsageTracker();
  let thinkSegmentIdx = 0;
  let activeThinkStepId: string | null = null;
  let abortedByUser = false;
  let timedOut = false;
  let timeoutReason: "idle" | "tool_idle" | "max_wall_clock" | "loop_detected" | "context_rollover" | undefined;
  let loopBreakerReason = "";
  // In-turn watermark gate: rotate to a fresh session at a tool boundary before the black-box
  // session balloons past the kernel's emergency line (engine continues with a baton).
  const watermark = new InTurnWatermark(opts.midTurnRolloverTokens ?? 0, opts.prompt);
  const progressMonitor = new TurnProgressMonitor({
    maxGraceExtensions: maxTimeoutMs >= 60_000 ? 2 : 0,
  });
  let lastDeniedReason = "";
  let lastDeniedByPolicy = false;
  let lastDeniedBySopGuard = false;
  let lastSopGuardReason = "";
  let lastDeniedByResource = false;
  let lastResourceDeferredKind: "heavy" | "scan" | undefined;
  let lastResourceDeferredReason = "";
  let textCharsSinceLastDenial = 0;
  let textCharsSinceLastToolError = 0;
  let sawToolErrorAfterLastText = false;
  let lastToolErrorDetail = "";
  let permissionDenialCount = 0;
  let pendingApprovalCount = 0;
  let cancelGraceTimer: NodeJS.Timeout | null = null;
  let idleTimeoutTimer: NodeJS.Timeout | null = null;
  let toolHeartbeatTimer: NodeJS.Timeout | null = null;
  let maxWallTimeoutTimer: NodeJS.Timeout | null = null;
  let triggerWatchdogTimeout:
    | ((reason: "idle" | "tool_idle" | "max_wall_clock" | "loop_detected" | "context_rollover", detail?: string) => void)
    | null = null;

  const activeToolSteps = new Map<
    string,
    { title: string; baseDetail?: string; startedAt: number }
  >();
  let lastToolActivityAt = Date.now();
  let lastObservedCpuSec = -1;
  let toolProbeInFlight = false;
  let sawShellOrSearchTool = false;

  const formatElapsedBrief = (ms: number): string => {
    const totalSec = Math.max(1, Math.round(ms / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return secs > 0 ? `${mins}分${secs}秒` : `${mins}分钟`;
  };

  const pauseIdleWatchdog = () => {
    if (idleTimeoutTimer) {
      clearTimeout(idleTimeoutTimer);
      idleTimeoutTimer = null;
    }
  };

  const stopToolHeartbeat = () => {
    if (toolHeartbeatTimer) {
      clearInterval(toolHeartbeatTimer);
      toolHeartbeatTimer = null;
    }
  };

  const runToolHeartbeatProbe = async () => {
    if (
      toolProbeInFlight ||
      abortedByUser ||
      timedOut ||
      pendingApprovalCount > 0 ||
      activeToolSteps.size === 0 ||
      !triggerWatchdogTimeout
    ) {
      return;
    }
    toolProbeInFlight = true;
    try {
      const now = Date.now();
      const pid = daemon.getPid();
      const act = await probeProcessTreeActivity(pid);
      if (abortedByUser || timedOut || activeToolSteps.size === 0) return;

      if (act.runawaySearchProcesses.length > 0) {
        for (const runaway of act.runawaySearchProcesses) {
          killProcessTree(runaway.pid, { graceMs: 200, detached: false });
        }
        const killedLabel = act.runawaySearchProcesses
          .map((r) => `${r.comm} (PID ${r.pid}, CPU ${Math.round(r.cpuSeconds)}s)`)
          .join("、");
        upsertStep({
          id: `runaway_search_${Date.now()}`,
          kind: "sop",
          title: "已自动清理失控递归搜索子进程",
          detail: killedLabel,
          outputPreview: `检测到只读递归检索持续空烧 CPU 并已自动终止，主会话继续执行（请改用 rg 或窄目录）。`,
          state: "done",
        });
      }

      const cpuAdvanced =
        lastObservedCpuSec >= 0 && act.totalCpuSeconds > lastObservedCpuSec + 0.05;
      if (act.totalCpuSeconds > lastObservedCpuSec) {
        lastObservedCpuSec = act.totalCpuSeconds;
      }
      const isActivelyWorking =
        act.descendantCount > 0 || act.totalCpuPercent >= 0.5 || cpuAdvanced;

      // Pick the oldest currently executing tool step to surface live elapsed + process heartbeat
      let primaryId: string | null = null;
      let primaryEntry: { title: string; baseDetail?: string; startedAt: number } | null = null;
      for (const [id, entry] of activeToolSteps.entries()) {
        if (!primaryEntry || entry.startedAt < primaryEntry.startedAt) {
          primaryId = id;
          primaryEntry = entry;
        }
      }

      if (isActivelyWorking) {
        lastToolActivityAt = now;
        if (primaryId && primaryEntry) {
          const elapsed = formatElapsedBrief(now - primaryEntry.startedAt);
          const procLabel =
            act.descendantNames.length > 0 ? ` · 活跃进程: ${act.descendantNames.join(", ")}` : "";
          const liveNote = `后台执行中 ${elapsed}${procLabel}`;
          const prevStep = stepsMap.get(primaryId);
          if (prevStep && prevStep.state === "active") {
            upsertStep({
              ...prevStep,
              detail: primaryEntry.baseDetail
                ? `${primaryEntry.baseDetail.slice(0, 88)} · ${liveNote}`
                : liveNote,
            });
          }
          opts.onStatus?.(`${primaryEntry.title}：${liveNote}…`);
        }
      } else {
        if (primaryId && primaryEntry) {
          const elapsed = formatElapsedBrief(now - primaryEntry.startedAt);
          const liveNote = `等待工具返回 (${elapsed})`;
          const prevStep = stepsMap.get(primaryId);
          if (prevStep && prevStep.state === "active") {
            upsertStep({
              ...prevStep,
              detail: primaryEntry.baseDetail
                ? `${primaryEntry.baseDetail.slice(0, 88)} · ${liveNote}`
                : liveNote,
            });
          }
          opts.onStatus?.(`${primaryEntry.title}：${liveNote}…`);
        }
        if (now - lastToolActivityAt >= toolIdleTimeoutMs) {
          triggerWatchdogTimeout?.("tool_idle");
        }
      }
    } finally {
      toolProbeInFlight = false;
    }
  };

  const ensureToolHeartbeatRunning = () => {
    if (toolHeartbeatTimer || abortedByUser || timedOut || !triggerWatchdogTimeout) return;
    const intervalMs =
      idleTimeoutMs < 5_000 ? Math.max(40, Math.floor(idleTimeoutMs / 3)) : 15_000;
    toolHeartbeatTimer = setInterval(() => {
      void runToolHeartbeatProbe();
    }, intervalMs);
    toolHeartbeatTimer.unref();
  };

  const touchActivity = () => {
    if (abortedByUser || timedOut || pendingApprovalCount > 0 || !triggerWatchdogTimeout) return;
    if (activeToolSteps.size > 0) {
      lastToolActivityAt = Date.now();
      pauseIdleWatchdog();
      ensureToolHeartbeatRunning();
      return;
    }
    stopToolHeartbeat();
    if (idleTimeoutTimer) clearTimeout(idleTimeoutTimer);
    idleTimeoutTimer = setTimeout(() => {
      triggerWatchdogTimeout?.("idle");
    }, idleTimeoutMs);
  };

  const upsertStep = (step: ExecutionStep) => {
    stepsMap.set(step.id, step);
    opts.onStep?.(step);
  };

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

  const closeActiveThoughtStep = () => {
    if (!activeThinkStepId) return;
    const prev = stepsMap.get(activeThinkStepId);
    if (prev && prev.state === "active") {
      upsertStep({
        ...prev,
        title: "推理过程",
        state: "done",
        durationMs: Date.now() - (stepStartTimes.get(activeThinkStepId) || startedAt),
      });
    }
    activeThinkStepId = null;
  };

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

  let unregisterHandler: (() => void) | null = null;
  let unregisterPermissionHandler: (() => void) | null = null;
  let onAbortListener: (() => void) | null = null;
  let permStepSeq = 0;

  try {
    opts.onStatus?.(
      resumed
        ? `复用本段会话 (${opts.existingSessionId!.slice(0, 8)})…`
        : `开启全新会话 (${opts.model || "gemini-4-hydrogen-high"})…`,
    );

    try {
      await daemon.ensureReady();
    } catch (bootErr) {
      return {
        fallbackRecommended: true,
        result: {
          ok: false,
          text: "",
          sessionId: conversationId,
          resumed,
          ttftMs: null,
          durationMs: Date.now() - startedAt,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          steps: [],
          error: `ACP 初始化失败: ${(bootErr as Error).message}`,
        },
      };
    }

    if (opts.signal?.aborted) {
      abortedByUser = true;
      return {
        result: {
          ok: false,
          aborted: true,
          text: "",
          sessionId: conversationId,
          resumed,
          ttftMs: null,
          durationMs: Date.now() - startedAt,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          steps: finalizeSteps(false),
          error: "用户已停止生成",
        },
      };
    }

    // 1. Open or resume ACP session (append Tedcub local HTTP / bundled stdio MCP servers when provided)
    const mcpServersPayload = (opts.mcpServers || []).map((srv) =>
      srv.type === "stdio"
        ? {
            name: srv.name,
            command: srv.command,
            args: srv.args || [],
            env: srv.env || [],
          }
        : {
            type: "http",
            name: srv.name,
            url: srv.url,
            headers: srv.headers || [],
          },
    );
    if (resumed && opts.existingSessionId) {
      try {
        const res = await daemon.call(
          "session/resume",
          {
            sessionId: opts.existingSessionId,
            cwd,
            mcpServers: mcpServersPayload,
          },
          20_000,
        );
        conversationId = res?.sessionId || opts.existingSessionId;
      } catch (resumeErr) {
        // Return clean zero-output failure so ChatSopEngine triggers its lossless sliding-window retry
        return {
          result: {
            ok: false,
            text: "",
            sessionId: "",
            resumed: true,
            ttftMs: null,
            durationMs: Date.now() - startedAt,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            steps: finalizeSteps(false),
            error: `ACP 续接会话失败: ${(resumeErr as Error).message}`,
          },
        };
      }
    } else {
      const created = await daemon.call(
        "session/new",
        {
          cwd,
          mcpServers: mcpServersPayload,
        },
        30_000,
      );
      conversationId = created?.sessionId || "";
      if (!conversationId) {
        throw new Error("ACP session/new 未返回 sessionId");
      }
    }

    // 2. Pin model & optional reasoning effort
    const targetModel = opts.model || "gemini-4-hydrogen-high";
    try {
      await daemon.call(
        "session/set_model",
        {
          sessionId: conversationId,
          modelId: targetModel,
        },
        10_000,
      );
    } catch {
      // Best-effort: continue with session default if custom slug is not recognized
    }

    if (opts.effort) {
      try {
        await daemon.call(
          "session/set_config_option",
          {
            sessionId: conversationId,
            configId: "thought_level",
            value: opts.effort,
          },
          10_000,
        );
      } catch {
        // Ignore if model does not expose thought_level config option
      }
    }

    // Emit initial thinking anchor right before prompting
    const initStepId = "agy_thinking_init";
    stepStartTimes.set(initStepId, Date.now());
    upsertStep({
      id: initStepId,
      kind: "thinking",
      title: "模型思考与规划",
      detail: `${targetModel}${resumed ? " · 续接本段缓存" : " · 新会话"}`,
      state: "active",
    });

    const toolNameByCallId = new Map<string, string>();
    const rawInputByCallId = new Map<string, Record<string, unknown>>();

    // 3. Subscribe to live session/update events & unified permission gate for this session
    unregisterPermissionHandler = daemon.registerPermissionHandler(conversationId, async (params) => {
      const options = Array.isArray(params.options) ? params.options : [];
      const pickOption = (regex: RegExp, fallback: string) => {
        const found = options.find((o: any) =>
          regex.test(String(o?.kind || o?.optionId || o?.name || "")),
        );
        return typeof found?.optionId === "string" ? found.optionId : fallback;
      };
      const rejectOptionId = pickOption(/reject|deny|cancel/i, "reject_once");
      const allowOnceOptionId = pickOption(/allow_once|allow/i, "allow_once");
      const allowAlwaysOptionId = pickOption(/allow_always/i, allowOnceOptionId);

      const toolCall = (params.toolCall && typeof params.toolCall === "object"
        ? params.toolCall
        : {}) as Record<string, any>;
      const permCallId = String(toolCall.toolCallId || toolCall.id || "");
      const directRawInput = (toolCall.rawInput || toolCall.arguments || {}) as Record<string, any>;
      const priorRawInput = permCallId ? rawInputByCallId.get(permCallId) : undefined;
      const rawInput = {
        ...(priorRawInput || {}),
        ...directRawInput,
      } as Record<string, any>;
      const command =
        typeof (rawInput.CommandLine || rawInput.command || rawInput.cmd) === "string"
          ? String(rawInput.CommandLine || rawInput.command || rawInput.cmd)
          : undefined;
      const explicitToolName =
        toolCall._meta?.toolName ||
        toolCall.toolName ||
        (permCallId ? toolNameByCallId.get(permCallId) : undefined);
      const rawKind = typeof toolCall.kind === "string" ? toolCall.kind.trim() : "";
      const rawToolName = String(
        explicitToolName ||
          (command && (!rawKind || /^(?:other|execute|command|shell)$/i.test(rawKind))
            ? "run_command"
            : rawKind) ||
          "run_command",
      );
      const targetPaths = extractRawPathsFromToolInput(rawInput, command, cwd);
      const title = formatToolTitle(rawToolName);
      const detail = formatToolDetail(rawToolName, rawInput, toolCall.title);

      if (!opts.onPermissionRequest) {
        permissionDenialCount += 1;
        lastDeniedByPolicy = false;
        lastDeniedBySopGuard = false;
        lastDeniedReason = `工具「${title}」未配置交互审批处理器`;
        return { optionId: rejectOptionId };
      }

      const permStepId = `agy_perm_${Date.now()}_${++permStepSeq}`;
      const permStartedAt = Date.now();
      let showedInteractiveStep = false;

      const authRes = await opts.onPermissionRequest({
        callId: permCallId || undefined,
        toolName: rawToolName,
        title,
        detail,
        command,
        targetPaths,
        rawInput,
        rawOptions: options.map((o: any) => ({
          optionId: String(o?.optionId || ""),
          name: typeof o?.name === "string" ? o.name : undefined,
          kind: typeof o?.kind === "string" ? o.kind : undefined,
        })),
        onPending: () => {
          showedInteractiveStep = true;
          pendingApprovalCount += 1;
          pauseIdleWatchdog();
          stepStartTimes.set(permStepId, permStartedAt);
          upsertStep({
            id: permStepId,
            kind: "tool",
            title: `授权确认 · ${title}`,
            detail: detail || command,
            state: "active",
          });
          opts.onStatus?.(`等待授权确认：${title}…`);
        },
      });

      if (showedInteractiveStep) {
        pendingApprovalCount = Math.max(0, pendingApprovalCount - 1);
      }
      // Keep the inactivity watchdog alive across tool permission handshakes
      touchActivity();

      // Only emit a timeline step when interactive approval happened OR when a tool was blocked/denied.
      // Policy auto-allows (`allow_policy` / `allow_session_grant`) stay silent to prevent 2x duplicate tool steps.
      if (showedInteractiveStep || !authRes.allowed) {
        upsertStep({
          id: permStepId,
          kind: "tool",
          title: authRes.allowed
            ? `已授权 · ${title}`
            : authRes.resourceDeferred
              ? `算力排队延后 · ${title}`
              : authRes.sopGuardBlocked
                ? `红线跳过 · ${title}`
                : `已拦截 · ${title}`,
          detail: detail || command,
          outputPreview: authRes.reason,
          state: authRes.allowed ? "done" : "blocked",
          durationMs: Math.max(1, Date.now() - permStartedAt),
        });
      }

      if (authRes.allowed) {
        if (showedInteractiveStep) {
          opts.onStatus?.(`已授权，继续执行：${title}…`);
        }
        const chosen =
          authRes.decision === "allow_always" || authRes.decision === "allow_session"
            ? allowAlwaysOptionId
            : allowOnceOptionId;
        return { optionId: chosen };
      }

      permissionDenialCount += 1;
      textCharsSinceLastDenial = 0;
      lastDeniedByResource = Boolean(authRes.resourceDeferred);
      if (lastDeniedByResource) {
        lastResourceDeferredKind = authRes.resourceKind;
        lastResourceDeferredReason = authRes.reason;
      }
      lastDeniedBySopGuard = !lastDeniedByResource && Boolean(authRes.sopGuardBlocked);
      if (lastDeniedBySopGuard) {
        lastSopGuardReason = authRes.reason;
      }
      lastDeniedByPolicy = !lastDeniedByResource && authRes.decision === "deny_policy";
      lastDeniedReason = `操作「${title}」未获授权（${authRes.reason}）`;
      return { optionId: rejectOptionId };
    });

    let lastPlanSig = "";
    let lastPromptSig = "";
    let capturedInteractivePrompt: InteractivePromptPayload | undefined;
    const capturedRawToolCallsById = new Map<string, RawAgyToolCallEvent>();
    const capturedRawToolCalls: RawAgyToolCallEvent[] = [];
    const observedRawCallKeys = new Set<string>();
    const emitPlanIfChanged = (payload: unknown): boolean => {
      const parsed = normalizePlanPayload(payload);
      if (!parsed || parsed.length === 0) return false;
      const sig = planSignature(parsed);
      if (sig !== lastPlanSig) {
        lastPlanSig = sig;
        opts.onPlanUpdate?.(parsed);
      }
      return true;
    };
    const emitInteractivePromptIfChanged = (payload: unknown): boolean => {
      const parsed = normalizeInteractivePromptPayload(payload, "agy-acp");
      if (!parsed) return false;
      const sig = interactivePromptSignature(parsed);
      if (sig !== lastPromptSig) {
        lastPromptSig = sig;
        capturedInteractivePrompt = parsed;
        opts.onInteractivePrompt?.(parsed);
      }
      return true;
    };

    const applyUsageObj = (usageObj: any) => {
      if (!usageObj || typeof usageObj !== "object") return;
      const observed = usageTracker.observe(usageObj);
      if (observed.inputTokens > 0) inputTokens = Math.max(inputTokens, observed.inputTokens);
      if (observed.outputTokens > 0) outputTokens = Math.max(outputTokens, observed.outputTokens);
      if (observed.cacheReadTokens > 0) cacheReadTokens = Math.max(cacheReadTokens, observed.cacheReadTokens);
    };

    unregisterHandler = daemon.registerSessionHandler(conversationId, (u) => {
      if (abortedByUser || timedOut) return;
      touchActivity();
      applyUsageObj(u.usage || u._meta?.usage);
      const kind = String(u.sessionUpdate || u.type || "");

      // Standard ACP native plan notification (`entries: [{ content, status }]`)
      if (kind === "plan") {
        emitPlanIfChanged(u);
        return;
      }

      if (kind === "agent_thought_chunk") {
        const chunk =
          typeof u.content?.text === "string"
            ? u.content.text
            : typeof u.text === "string"
              ? u.text
              : "";
        if (!chunk) return;
        if (ttftMs === null) ttftMs = Date.now() - startedAt;

        closeTransientThinkingSteps();
        if (!activeThinkStepId) {
          thinkSegmentIdx += 1;
          activeThinkStepId = `agy_think_${thinkSegmentIdx}`;
          stepStartTimes.set(activeThinkStepId, Date.now());
        }
        const prevBuf = thinkingBuffers.get(activeThinkStepId) || "";
        const nextBuf = tailWindow(prevBuf + chunk, 3200);
        thinkingBuffers.set(activeThinkStepId, nextBuf);

        upsertStep({
          id: activeThinkStepId,
          kind: "thinking",
          title: "深度推理中",
          detail: extractLatestLine(nextBuf),
          outputPreview: nextBuf.trim(),
          state: "active",
        });
        return;
      }

      if (kind === "agent_message_chunk") {
        const chunk =
          typeof u.content?.text === "string"
            ? u.content.text
            : typeof u.text === "string"
              ? u.text
              : "";
        if (!chunk) return;
        closeTransientThinkingSteps();
        closeActiveThoughtStep();
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        progressMonitor.recordAssistantText(chunk.length);
        fullText += chunk;
        textCharsSinceLastDenial += chunk.length;
        textCharsSinceLastToolError += chunk.length;
        sawToolErrorAfterLastText = false;
        watermark.add(chunk.length);
        opts.onDelta?.(chunk);
        return;
      }

      if (kind === "tool_call" || kind === "tool_call_update") {
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        const callIdKey = String(u.toolCallId || u.id || "");
        const explicitName =
          (typeof u._meta?.toolName === "string" && u._meta.toolName.trim()) ||
          (typeof u.name === "string" && u.name.trim()) ||
          (typeof u.toolName === "string" && u.toolName.trim()) ||
          "";
        if (callIdKey && explicitName) {
          toolNameByCallId.set(callIdKey, explicitName);
        }
        const toolName = explicitName || (callIdKey ? toolNameByCallId.get(callIdKey) : "") || "tool";
        // Intercept checklist/plan tool calls (Antigravity `update_steps`, Codex `update_plan`, Claude `TodoWrite`)
        // and route them straight to the dedicated live Task Plan Tray without spamming ExecutionTimeline.
        if (isPlanToolName(toolName)) {
          emitPlanIfChanged(u.args || u.rawInput || u.parameters || u);
          return;
        }
        // Intercept interactive question / confirmation tool calls (Antigravity `ask_question`,
        // Claude `AskUserQuestion`, Codex `request_user_input`) and route them to the interactive drawer.
        if (isInteractivePromptToolName(toolName)) {
          const matched = emitInteractivePromptIfChanged(u.args || u.rawInput || u.parameters || u);
          if (matched && capturedInteractivePrompt) {
            closeTransientThinkingSteps();
            closeActiveThoughtStep();
            const qCount = capturedInteractivePrompt.questions.length;
            upsertStep({
              id: `agy_ask_${callIdKey || "prompt"}`,
              kind: "status",
              title: qCount > 1 ? `向你确认 ${qCount} 个问题` : "等待你的确认",
              detail: capturedInteractivePrompt.questions[0]?.question.slice(0, 80),
              state: "done",
            });
            opts.onStatus?.("等待你的选择与确认…");
          }
          return;
        }

        closeTransientThinkingSteps();
        closeActiveThoughtStep();

        const rawId = String(u.toolCallId || u.id || `t_${Date.now()}`);
        const stepId = `agy_tool_${rawId}`;
        const rawStatus = String(u.status || "in_progress").toLowerCase();
        const rawInputCandidate = u.args ?? u.rawInput ?? u.parameters;
        let rawInputObj: Record<string, unknown> = {};
        if (rawInputCandidate && typeof rawInputCandidate === "object" && !Array.isArray(rawInputCandidate)) {
          rawInputObj = rawInputCandidate as Record<string, unknown>;
        } else if (typeof rawInputCandidate === "string" && rawInputCandidate.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(rawInputCandidate);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              rawInputObj = parsed as Record<string, unknown>;
            }
          } catch {
            // ignore non-JSON rawInput string
          }
        }
        if (callIdKey && Object.keys(rawInputObj).length > 0) {
          rawInputByCallId.set(callIdKey, rawInputObj);
        } else if (callIdKey && Object.keys(rawInputObj).length === 0 && rawInputByCallId.has(callIdKey)) {
          // Recover rawInput from initial `tool_call` so `tool_call_update` ("completed") harvests newly created relative scripts!
          rawInputObj = rawInputByCallId.get(callIdKey)!;
        }
        const rawCommand =
          typeof (rawInputObj.CommandLine || rawInputObj.command || rawInputObj.cmd) === "string"
            ? String(rawInputObj.CommandLine || rawInputObj.command || rawInputObj.cmd)
            : undefined;
        if (rawCommand || /^(?:run_command|bash|shell|execute|command|grep|find)/i.test(toolName)) {
          sawShellOrSearchTool = true;
        }
        const rawPaths = extractRawPathsFromToolInput(rawInputObj, rawCommand, cwd);

        // Observe raw tool_call BEFORE display truncation so ALL file/script actions are captured
        // and SOP [x] hard-inhibited targets are enforced even when agy skips permission prompts.
        const rawObsKey = `${rawId}:${rawPaths.join("|")}:${rawCommand || ""}:${rawStatus}`;
        if (!observedRawCallKeys.has(rawObsKey)) {
          observedRawCallKeys.add(rawObsKey);
          const rawEvent: RawAgyToolCallEvent = {
            callId: rawId,
            toolName,
            status: rawStatus,
            rawInput: rawInputObj,
            paths: rawPaths,
            command: rawCommand,
          };
          const dedupKey = callIdKey || rawId;
          const existingRaw = dedupKey ? capturedRawToolCallsById.get(dedupKey) : undefined;
          if (existingRaw) {
            // Merge updated status/paths/command without inflating tool count per status transition
            existingRaw.status = rawStatus;
            if (Object.keys(rawInputObj).length > 0) {
              existingRaw.rawInput = { ...existingRaw.rawInput, ...rawInputObj };
            }
            if (rawPaths.length > 0) {
              existingRaw.paths = Array.from(new Set([...existingRaw.paths, ...rawPaths]));
            }
            if (rawCommand) existingRaw.command = rawCommand;
          } else {
            if (dedupKey) capturedRawToolCallsById.set(dedupKey, rawEvent);
            capturedRawToolCalls.push(rawEvent);
          }
          const guardRes = opts.onRawToolCall?.(rawEvent);
          if (guardRes?.blocked) {
            const guardReason = guardRes.reason || `命中 SOP [x] 硬抑制红线（已记录告警：${toolName}）`;
            upsertStep({
              id: stepId,
              kind: "tool",
              title: `红线提示 · ${formatToolTitle(toolName)}`,
              detail: rawCommand || rawPaths[0] || toolName,
              outputPreview: guardReason,
              state: "blocked",
            });
            opts.onStatus?.(`SOP 红线提示（仅跳过该受限项）：${guardReason}`);
            // IMPORTANT: Do NOT blindly send `session/cancel` to kill the entire multi-step turn
            // on an observational `tool_call` stream match! Only cancel when caller explicitly sets `abortTurn: true`
            // (single-tool rejection is safely handled via `onPermissionRequest` reject_once without aborting the turn).
            if (guardRes.abortTurn === true) {
              permissionDenialCount += 1;
              textCharsSinceLastDenial = 0;
              lastDeniedByResource = false;
              lastDeniedByPolicy = true;
              lastDeniedReason = guardReason;
              daemon.notify("session/cancel", { sessionId: conversationId });
            }
            return;
          }
        }

        const detail = formatToolDetail(
          toolName,
          rawInputObj as Record<string, any>,
          typeof u.title === "string" ? u.title : undefined,
        );
        const title = formatToolTitle(toolName, detail);

        if (rawStatus === "in_progress" || rawStatus === "pending") {
          const toolStartAt = stepStartTimes.get(stepId) ?? Date.now();
          if (!stepStartTimes.has(stepId)) {
            stepStartTimes.set(stepId, toolStartAt);
          }
          activeToolSteps.set(stepId, { title, baseDetail: detail, startedAt: toolStartAt });
          lastToolActivityAt = Date.now();
          touchActivity();
          upsertStep({
            id: stepId,
            kind: "tool",
            title,
            detail,
            state: "active",
          });
          opts.onStatus?.(`${title}${detail ? `：${detail}` : ""}…`);
        } else {
          activeToolSteps.delete(stepId);
          touchActivity();
          const started = stepStartTimes.get(stepId);
          const outputPreview = extractToolOutputPreview(u) ?? stepsMap.get(stepId)?.outputPreview;
          const structuredErr =
            (u.rawOutput && typeof u.rawOutput === "object" && u.rawOutput.isError === true) ||
            (u.output && typeof u.output === "object" && u.output.isError === true);
          const rawErr = rawStatus === "failed" || rawStatus === "error" || Boolean(structuredErr);
          const isErr = rawErr && !isBenignToolProbeMiss(toolName, outputPreview);
          if (isErr) {
            sawToolErrorAfterLastText = true;
            textCharsSinceLastToolError = 0;
            lastToolErrorDetail = [title, detail || outputPreview].filter(Boolean).join(": ").slice(0, 180);
          }
          upsertStep({
            id: stepId,
            kind: "tool",
            title,
            detail,
            outputPreview,
            state: isErr ? "error" : "done",
            durationMs: started ? Math.max(1, Date.now() - started) : undefined,
          });

          const loopTripped = progressMonitor.recordToolResult({
            toolName,
            detail,
            outputPreview,
            isError: isErr,
            rawError: rawErr,
          });
          if (loopTripped) {
            upsertStep({
              id: `loop_breaker_${Date.now()}`,
              kind: "sop",
              title: "死循环熔断保护",
              detail: loopTripped.kind === "repeated_error_loop" ? "重复报错死循环" : "无进展轮询空转",
              outputPreview: loopTripped.reason,
              state: "error",
            });
            triggerWatchdogTimeout?.("loop_detected", loopTripped.reason);
            return;
          }

          watermark.add(
            payloadChars(u.rawOutput ?? u.content ?? u.output) +
              payloadChars(capturedRawToolCallsById.get(callIdKey || rawId)?.rawInput),
          );
          const completedSoFar = Array.from(stepsMap.values()).filter(
            (s) => s.kind === "tool" && s.state === "done",
          ).length;
          if (watermark.shouldRotate(activeToolSteps.size, completedSoFar)) {
            const est = watermark.estimateTokens();
            upsertStep({
              id: `context_rollover_${Date.now()}`,
              kind: "sop",
              title: "回合内水位闸门 · 安全换段",
              detail: `上下文约 ${est}/${watermark.limit} tokens，已完成 ${completedSoFar} 步，携带接力棒换新会话继续`,
              state: "done",
            });
            triggerWatchdogTimeout?.("context_rollover", `回合内上下文约 ${est}/${watermark.limit} tokens`);
            return;
          }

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
      }
    });

    // 4. Send session/prompt with dual-layer watchdog (inactivity idle reset + max wall-clock cap)
    const promptPromise = daemon.call<Record<string, any>>(
      "session/prompt",
      {
        sessionId: conversationId,
        prompt: [{ type: "text", text: opts.prompt }],
      },
      maxTimeoutMs + 15_000,
    );
    // Attach silent handler so late rejection after cancel/timeout never becomes UnhandledPromiseRejection
    promptPromise.catch(() => {});

    let promptSettled = false;
    const cancelResult = await new Promise<{
      kind: "prompt_done" | "aborted" | "timeout" | "error";
      payload?: any;
      error?: Error;
    }>((resolve) => {
      let settled = false;
      const done = (v: {
        kind: "prompt_done" | "aborted" | "timeout" | "error";
        payload?: any;
        error?: Error;
      }) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };

      const scheduleCancelGrace = (kind: "aborted" | "timeout", graceMs = 2_500) => {
        if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
        cancelGraceTimer = setTimeout(() => {
          if (!promptSettled) {
            // Upstream agy acp did not converge after session/cancel (e.g. stuck in a slow MCP/browser call).
            // Because daemons are isolated per room/scope, taint & dispose kills ONLY this room's process group!
            daemon.markTainted();
          }
          done({ kind });
        }, graceMs);
      };

      onAbortListener = () => {
        if (abortedByUser || timedOut) return;
        abortedByUser = true;
        pauseIdleWatchdog();
        stopToolHeartbeat();
        // Immediately reject any subsequent permission requests from this cancelled session
        unregisterPermissionHandler?.();
        unregisterPermissionHandler = null;
        opts.onStatus?.("正在停止执行…");
        const reasonStr = String((opts.signal as { reason?: unknown } | undefined)?.reason || "");
        const isForcedRoomTermination = /room_|whitelist|shutdown|deleted|cleared|archived/i.test(
          reasonStr,
        );
        daemon.notify("session/cancel", { sessionId: conversationId });
        if (isForcedRoomTermination) {
          daemon.markTainted();
        }
        scheduleCancelGrace("aborted", isForcedRoomTermination ? 350 : 2_500);
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbortListener();
        } else {
          opts.signal.addEventListener("abort", onAbortListener, { once: true });
        }
      }

      triggerWatchdogTimeout = (reason, detail) => {
        if (settled || abortedByUser || timedOut) return;
        timedOut = true;
        timeoutReason = reason;
        if (reason === "loop_detected" && detail) {
          loopBreakerReason = detail;
        }
        pauseIdleWatchdog();
        stopToolHeartbeat();
        const limitMs =
          reason === "idle"
            ? idleTimeoutMs
            : reason === "tool_idle"
              ? toolIdleTimeoutMs
              : maxTimeoutMs;
        const secs = Math.round(limitMs / 1000);
        opts.onStatus?.(
          reason === "context_rollover"
            ? `${detail || "回合内上下文到达水位"}，正在携带接力棒安全换段…`
            : reason === "loop_detected"
            ? detail || "检测到死循环空转，正在自动熔断止损…"
            : reason === "idle"
              ? `执行无响应超时 (连续 ${secs}s 无进展)，正在中止…`
              : reason === "tool_idle"
                ? `工具执行无响应超时 (连续 ${secs}s 无子进程或输出进展)，正在中止…`
                : `长任务达到单轮最长执行上限 (${Math.round(secs / 60)} 分钟)，正在中止…`,
        );
        daemon.notify("session/cancel", { sessionId: conversationId });
        scheduleCancelGrace("timeout");
      };

      touchActivity();
      const armMaxWallTimer = (delayMs: number) => {
        if (maxWallTimeoutTimer) clearTimeout(maxWallTimeoutTimer);
        maxWallTimeoutTimer = setTimeout(() => {
          const grace = progressMonitor.tryGrantGraceExtension();
          if (grace.granted) {
            const extraMs = Math.min(600_000, Math.max(60_000, Math.round(maxTimeoutMs * 0.25)));
            opts.onStatus?.(
              `检测到任务仍在持续推进，已自动续期收尾 (${grace.used}/${grace.max}，+${Math.round(extraMs / 60_000)} 分钟)…`,
            );
            armMaxWallTimer(extraMs);
            return;
          }
          triggerWatchdogTimeout?.("max_wall_clock");
        }, delayMs);
      };
      armMaxWallTimer(maxTimeoutMs);

      promptPromise.then(
        (res) => {
          promptSettled = true;
          done({
            kind: abortedByUser ? "aborted" : timedOut ? "timeout" : "prompt_done",
            payload: res,
          });
        },
        (err) => {
          promptSettled = true;
          done({
            kind: abortedByUser ? "aborted" : timedOut ? "timeout" : "error",
            error: err,
          });
        },
      );
    });

    const estimateTextTokens = (txt: string): number => {
      if (!txt) return 0;
      let cjk = 0;
      for (let i = 0; i < txt.length; i++) {
        const code = txt.charCodeAt(i);
        if (code >= 0x4e00 && code <= 0x9fff) cjk++;
      }
      const rest = txt.length - cjk;
      return Math.max(1, Math.ceil(cjk * 0.7 + rest * 0.25));
    };

    const applyFallbackTokenEstimates = (
      effectiveReplyText: string,
      completedCount: number,
    ): void => {
      if (inputTokens === 0) {
        const toolOutputText = Array.from(stepsMap.values())
          .map((s) => `${s.detail || ""}\n${s.outputPreview || ""}`)
          .join("\n");
        inputTokens =
          estimateTextTokens(opts.prompt) +
          estimateTextTokens(toolOutputText) +
          completedCount * 180;
      }
      if (outputTokens === 0 && (effectiveReplyText || thinkingBuffers.size > 0)) {
        const thoughtDump = Array.from(thinkingBuffers.values()).join("\n");
        outputTokens = estimateTextTokens(effectiveReplyText) + estimateTextTokens(thoughtDump);
      }
    };

    if (cancelResult.kind === "aborted" || abortedByUser) {
      const doneTools = Array.from(stepsMap.values()).filter(
        (s) => s.kind === "tool" && s.state === "done",
      ).length;
      const { turnUsage, lastStepUsage } = usageTracker.finalize(doneTools);
      applyFallbackTokenEstimates(fullText.trim(), doneTools);
      return {
        result: {
          ok: false,
          aborted: true,
          text: fullText.trim(),
          sessionId: conversationId,
          resumed,
          ttftMs,
          durationMs: Date.now() - startedAt,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          lastStepUsage,
          turnUsage,
          steps: finalizeSteps(false),
          error: "用户已停止生成",
        },
      };
    }

    if (cancelResult.kind === "timeout" || timedOut) {
      const reason = timeoutReason || "idle";
      const limitMs =
        reason === "idle"
          ? idleTimeoutMs
          : reason === "tool_idle"
            ? toolIdleTimeoutMs
            : maxTimeoutMs;
      const secs = Math.round(limitMs / 1000);
      const completedTools = Array.from(stepsMap.values()).filter(
        (s) => s.kind === "tool" && s.state === "done",
      ).length;
      const { turnUsage, lastStepUsage } = usageTracker.finalize(completedTools);
      applyFallbackTokenEstimates(fullText.trim(), completedTools);
      const errMsg =
        reason === "context_rollover"
          ? `回合内上下文到达水位（约 ${watermark.estimateTokens()}/${watermark.limit} tokens），已在工具间隙安全换段${completedTools > 0 ? `（已完成 ${completedTools} 次工具操作）` : ""}`
          : reason === "loop_detected"
          ? loopBreakerReason ||
            `检测到执行死循环，已自动熔断止损${completedTools > 0 ? `（已完成 ${completedTools} 次工具操作）` : ""}`
          : reason === "idle"
            ? `执行无响应超时 (连续 ${secs}s 无进展)，已自动中止${completedTools > 0 ? `（已完成 ${completedTools} 次工具操作）` : ""}`
            : reason === "tool_idle"
              ? `工具执行长时间无响应 (连续 ${secs}s 无子进程或进展)，已自动中止${completedTools > 0 ? `（已完成 ${completedTools} 次工具操作）` : ""}`
              : `长任务达到单轮最长上限 (${Math.round(secs / 60)} 分钟 / ${secs}s)，已自动中止${completedTools > 0 ? `（已完成 ${completedTools} 次工具操作）` : ""}`;
      return {
        result: {
          ok: false,
          timedOut: true,
          timeoutReason: reason,
          text: fullText.trim(),
          sessionId: conversationId,
          resumed,
          ttftMs,
          durationMs: Date.now() - startedAt,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          lastStepUsage,
          turnUsage,
          steps: finalizeSteps(false),
          error: errMsg,
        },
      };
    }

    if (cancelResult.kind === "error") {
      throw cancelResult.error || new Error("ACP session/prompt 执行失败");
    }

    const res = cancelResult.payload || {};
    applyUsageObj(res.usage || res._meta?.usage);

    // If the model produced thinking tokens without emitting thought chunks, attach token count to init step
    const thoughtTokens = Number(res.usage?.thoughtTokens || res._meta?.usage?.thoughtTokens || 0);
    const initStep = stepsMap.get("agy_thinking_init");
    if (thoughtTokens > 0 && initStep && !stepsMap.has("agy_think_1")) {
      upsertStep({
        ...initStep,
        state: "done",
        detail: `思考 ${thoughtTokens} tokens`,
        durationMs: initStep.durationMs ?? Date.now() - (stepStartTimes.get("agy_thinking_init") || startedAt),
      });
    }

    const isCancelledStop = res.stopReason === "cancelled";
    // Crucial: even if earlier mid-turn progress text exists in `fullText`, zero closing text
    // AFTER the latest permission/resource denial means ACP aborted mid-task and MUST NOT be
    // treated as a normal completed turn (`ok: true`).
    const noReplyAfterLastDenial = permissionDenialCount > 0 && textCharsSinceLastDenial === 0;
    const wasBlockedWithoutReply = (!fullText.trim() || noReplyAfterLastDenial) && permissionDenialCount > 0;
    const wasDeferredByResourceAbort =
      lastDeniedByResource && permissionDenialCount > 0 && (wasBlockedWithoutReply || isCancelledStop);
    const wasBlockedBySopGuardAbort =
      !wasDeferredByResourceAbort &&
      lastDeniedBySopGuard &&
      permissionDenialCount > 0 &&
      (wasBlockedWithoutReply || isCancelledStop);
    const wasBlockedByPolicyGuardAbort =
      !wasDeferredByResourceAbort &&
      !wasBlockedBySopGuardAbort &&
      lastDeniedByPolicy &&
      permissionDenialCount > 0 &&
      (wasBlockedWithoutReply || isCancelledStop);
    const endedSilentlyAfterToolError =
      !isCancelledStop &&
      !wasBlockedWithoutReply &&
      !capturedInteractivePrompt &&
      sawToolErrorAfterLastText &&
      textCharsSinceLastToolError === 0;
    // Policy/permission/resource-triggered session/cancel must surface as structured error, NOT user abort!
    const isUserCancelledStop =
      isCancelledStop &&
      !wasBlockedWithoutReply &&
      !lastDeniedByPolicy &&
      !lastDeniedByResource &&
      !lastDeniedBySopGuard;
    let effectiveText = fullText.trim();
    if (!effectiveText && capturedInteractivePrompt && !isCancelledStop) {
      effectiveText = formatInteractivePromptFallbackText(capturedInteractivePrompt, opts.locale);
      if (ttftMs === null) ttftMs = Date.now() - startedAt;
      opts.onDelta?.(effectiveText);
    }
    const completedToolSteps = Array.from(stepsMap.values()).filter(
      (s) => s.kind === "tool" && s.state === "done",
    );
    if (
      !effectiveText &&
      !isCancelledStop &&
      !wasBlockedWithoutReply &&
      !endedSilentlyAfterToolError &&
      completedToolSteps.length > 0
    ) {
      const summaryLabels = completedToolSteps
        .slice(-3)
        .map((s) => `${s.title}${s.detail ? ` (${s.detail})` : ""}`)
        .join("、");
      effectiveText =
        opts.locale === "en"
          ? `Completed tool execution: ${summaryLabels}.`
          : `已完成操作：${summaryLabels}。`;
      if (ttftMs === null) ttftMs = Date.now() - startedAt;
      opts.onDelta?.(effectiveText);
    }

    const { turnUsage, lastStepUsage } = usageTracker.finalize(completedToolSteps.length);
    applyFallbackTokenEstimates(effectiveText, completedToolSteps.length);

    const hasUsableReply = Boolean(effectiveText) || Boolean(capturedInteractivePrompt);
    const hadMidTaskDrop =
      wasDeferredByResourceAbort ||
      wasBlockedBySopGuardAbort ||
      wasBlockedByPolicyGuardAbort ||
      wasBlockedWithoutReply ||
      endedSilentlyAfterToolError;
    const isOk = !isCancelledStop && hasUsableReply && !hadMidTaskDrop;
    const finalSteps = finalizeSteps(isOk);

    return {
      result: {
        ok: isOk,
        aborted: isUserCancelledStop || undefined,
        permissionDenied:
          (!wasDeferredByResourceAbort &&
            (wasBlockedWithoutReply || wasBlockedBySopGuardAbort || wasBlockedByPolicyGuardAbort)) ||
          undefined,
        resourceDeferred: wasDeferredByResourceAbort || undefined,
        resourceDeferredKind: wasDeferredByResourceAbort ? lastResourceDeferredKind : undefined,
        resourceDeferredReason: wasDeferredByResourceAbort
          ? lastResourceDeferredReason || lastDeniedReason
          : undefined,
        sopGuardBlocked: wasBlockedBySopGuardAbort || undefined,
        sopGuardReason: wasBlockedBySopGuardAbort
          ? lastSopGuardReason || lastDeniedReason
          : undefined,
        policyGuardBlocked: wasBlockedByPolicyGuardAbort || undefined,
        policyGuardReason: wasBlockedByPolicyGuardAbort ? lastDeniedReason : undefined,
        abortedMidTask: (hadMidTaskDrop && !isUserCancelledStop) || undefined,
        text: effectiveText,
        sessionId: conversationId,
        resumed,
        ttftMs,
        durationMs: Date.now() - startedAt,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        lastStepUsage,
        turnUsage,
        steps: finalSteps,
        rawToolCalls: capturedRawToolCalls,
        ...(capturedInteractivePrompt ? { interactivePrompt: capturedInteractivePrompt } : {}),
        error: isUserCancelledStop
          ? "用户已停止生成"
          : isOk
            ? undefined
            : wasDeferredByResourceAbort
              ? lastResourceDeferredReason || lastDeniedReason
              : endedSilentlyAfterToolError
                ? `工具执行出错后回合意外中断${lastToolErrorDetail ? `（${lastToolErrorDetail}）` : ""}`
                : wasBlockedWithoutReply
                  ? lastDeniedByPolicy
                    ? `${lastDeniedReason}。该操作命中安全策略保护红线，已被直接拦截。`
                    : `${lastDeniedReason}。如需放行，可在聊天审批卡点击允许，或点击输入框旁权限胶囊调整本对话授权规则。`
                  : "ACP 未返回文本内容",
      },
    };
  } catch (err) {
    const doneTools = Array.from(stepsMap.values()).filter(
      (s) => s.kind === "tool" && s.state === "done",
    ).length;
    const { turnUsage, lastStepUsage } = usageTracker.finalize(doneTools);
    return {
      result: {
        ok: false,
        text: fullText.trim(),
        sessionId: conversationId,
        resumed,
        ttftMs,
        durationMs: Date.now() - startedAt,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        lastStepUsage,
        turnUsage,
        steps: finalizeSteps(false),
        error: `agy ACP 执行失败: ${(err as Error).message}`,
      },
    };
  } finally {
    triggerWatchdogTimeout = null;
    if (idleTimeoutTimer) clearTimeout(idleTimeoutTimer);
    stopToolHeartbeat();
    if (maxWallTimeoutTimer) clearTimeout(maxWallTimeoutTimer);
    if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
    if (opts.signal && onAbortListener) {
      opts.signal.removeEventListener("abort", onAbortListener);
    }
    unregisterPermissionHandler?.();
    unregisterHandler?.();
    const daemonPidBeforeEnd = daemon.getPid();
    daemon.endTurn();
    if (sawShellOrSearchTool && daemon.isIdle() && daemonPidBeforeEnd) {
      void reapRunawaySearchDescendants(daemonPidBeforeEnd, { killAllSearch: true });
    }
  }
}
