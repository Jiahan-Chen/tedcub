import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyFileRewind,
  captureFilePreImage,
  collapseFileMutationsForMessages,
  finalizeTurnFileMutations,
  shouldSkipRewindTracking,
} from "./file-rewind.js";
import { createRandomPixelAvatar, UNKNOWN_PERSONA_AVATAR } from "./avatars.js";
import { resolveFallbackWorkspaceDir } from "./fallback-workspace.js";
import { DiagnosticsLogger, type ToolErrorLogEntry, type TurnTrace } from "./diagnostics.js";
import {
  computeHotContextDigest,
  formatHotContextPrompt,
  HotContextStore,
  inferProjectRoot,
  sanitizeHotTopic,
  type HotContextData,
  type HotDecisionEntry,
  type HotProjectEntry,
  type HotScriptEntry,
} from "./hot-context.js";
import { SopHubAdapter, type SopHubSnapshot } from "./hub.js";
import {
  TrailGovernanceError,
  validateBackpropCandidate,
  validateTrailCandidate,
  type TrailExecutionEvidence,
  type TrailGovernanceResult,
} from "./trail-governance.js";
import {
  buildTopicSummary,
  inferSubstantivePersonaMeta,
  isSubstantiveTopic,
  resolveTurnLocale,
  summarizeSegmentTopic,
  type PersonaInitPayload,
} from "./persona-init.js";
import {
  buildModelTokenKey,
  normalizeModelTokenOverrideMap,
  resolveEffectiveSoftTokenLimit,
} from "./model-token-profile.js";
import {
  buildWorkingContext,
  computeEffectiveWindowWatermark,
  estimateTokens,
  shouldTriggerRollover,
} from "./rollover.js";
import {
  computeNextRunAfterExecution,
  isProgrammaticWaitTask,
  resolveNormalizedScheduleInput,
} from "./scheduler.js";
import {
  formatMessagePreview,
  LocalSopStorage,
  type DatasetQueryOptions,
  type RoomMessagesWindowOptions,
} from "./storage.js";
import { UpstreamSopCoreBridge } from "./upstream-core.js";
import {
  collectActiveParentRoomIds,
  isHiddenChildSubRoom,
  isWorkflowSubRoom,
  WORKFLOW_STAGE_MARKER,
  type AppLocale,
  type ChatArchiveStats,
  type ChatAttachment,
  type ChatDatasetRecord,
  type ChatMessage,
  type ContextStrategyConfig,
  type CreateScheduledTaskInput,
  type ConversationSummaryBaton,
  type ExecutionStep,
  type FileMutationRecord,
  type FileMutationSource,
  type GlobalMessageSearchResult,
  type InflightTurnRecord,
  type InteractivePromptPayload,
  type KernelConfig,
  type LogicalAsset,
  type ModelTokenOverride,
  type PagedDatasetResult,
  type PagedRoomMessagesResult,
  type PagedTrashResult,
  type PendingDispatchReport,
  type PendingSupervisorHandoffNotice,
  type Persona,
  type RewindMode,
  type RewindPreviewResult,
  type RewindResult,
  type RolloverEvent,
  type RoomAuthState,
  type RoomSquadState,
  type ScheduledTask,
  type ScheduledTaskPurpose,
  type ScheduledTaskSelfCheckMeta,
  type ScheduledTaskStatus,
  type SegmentBookmark,
  type SopActivationSummary,
  type SopBackpropResult,
  type SopGraphValidationResult,
  type SopRunState,
  type SopUpstreamUpdateCheck,
  type SquadDispatchRunRecord,
  type TaskPlanStep,
  type ThinkingEffort,
  type SegmentContextUsage,
  type ToolGuardDecision,
  type TrailEntry,
  type TrailSign,
  type TrashCharacterItem,
  type UndoRewindResult,
  type UpdateScheduledTaskPatch,
  type UpstreamCoreStatus,
  type UsageSemantics,
  type VirtualRoom,
  type WorkflowStageId,
  type WorkflowSubRoomMeta,
  type WorkingContext,
} from "./types.js";

const MAX_ROOM_ASSETS_LRU = 12;

export function isNoisyAssetPath(rawPath: string): boolean {
  const norm = (rawPath || "").replace(/\\/g, "/").trim();
  if (!norm) return true;
  if (/[*?<>|;`${}()[\]"'\r\n]|%0?\d+[dsx]|\\$/.test(rawPath.trim())) return true;
  const trimmedNoTrail = norm.length > 1 ? norm.replace(/\/+$/, "") : norm;
  const homeNorm = path.resolve(os.homedir()).replace(/\\/g, "/").replace(/\/+$/, "");
  if (
    trimmedNoTrail === "/" ||
    trimmedNoTrail === "/Users" ||
    trimmedNoTrail === "/home" ||
    trimmedNoTrail === homeNorm ||
    /^\/(?:api|v[12]|oauth|graphql|dev|etc|proc|sys)(?:\/|$)/i.test(trimmedNoTrail) ||
    trimmedNoTrail === "/System" ||
    norm.startsWith("/System/") ||
    trimmedNoTrail === "/Library" ||
    norm.startsWith("/Library/") ||
    trimmedNoTrail === `${homeNorm}/Library` ||
    norm.startsWith(`${homeNorm}/Library/`) ||
    trimmedNoTrail === "/opt/homebrew" ||
    norm.startsWith("/opt/homebrew/") ||
    trimmedNoTrail === "/Applications" ||
    norm.startsWith("/Applications/") ||
    norm.startsWith("/usr/") ||
    norm.startsWith("/bin/") ||
    norm.startsWith("/sbin/") ||
    norm.startsWith("/private/tmp/") ||
    trimmedNoTrail === `${homeNorm}/.tedcub` ||
    trimmedNoTrail === `${homeNorm}/.gemini` ||
    trimmedNoTrail === `${homeNorm}/.antigravity` ||
    norm.includes("/.gemini/") ||
    norm.includes("/.antigravity/") ||
    norm.includes("/.config/") ||
    norm.includes("/.local/") ||
    norm.includes("/.cache/") ||
    norm.includes("/.npm/") ||
    norm.includes("/.cargo/")
  ) {
    return true;
  }
  return (
    norm.includes("/.gemini/antigravity/brain/") ||
    norm.includes("/scratch/") ||
    norm.includes("/.tedcub/") ||
    norm.includes("/node_modules/") ||
    norm.includes("/.git/") ||
    norm.includes("/_tmp") ||
    norm.includes("/tmp/") ||
    norm.startsWith("/tmp/") ||
    /\/(?:_?tmp|temp|cache|frames?)[-_/.]/i.test(norm) ||
    /\.(?:tmp|part|crdownload|lock|log|pyc)$/i.test(norm) ||
    /(?:^|\/)(?:frame|chunk|seg|L\d+)[_-]\d+\.(?:png|jpg|jpeg|webp|mp3|wav|pcm|mp4)$/i.test(norm)
  );
}

function upsertRoomAssetLru(room: VirtualRoom, filePath: string, now: string): void {
  if (isNoisyAssetPath(filePath)) return;
  const existingIdx = room.assets.findIndex((a) => a.location === filePath);
  if (existingIdx >= 0) {
    const [existing] = room.assets.splice(existingIdx, 1);
    existing.addedAt = now;
    room.assets.push(existing);
    return;
  }
  const kind: LogicalAsset["kind"] =
    fs.existsSync(filePath) && fs.statSync(filePath).isDirectory() ? "folder" : "file";
  room.assets.push({
    id: makeId("asset"),
    label: path.basename(filePath) || filePath,
    location: filePath,
    kind,
    addedAt: now,
  });
  while (room.assets.length > MAX_ROOM_ASSETS_LRU) {
    // Prefer evicting the oldest non-folder file first so project root folders stay anchored
    const evictIdx = room.assets.findIndex((a) => a.kind !== "folder");
    room.assets.splice(evictIdx >= 0 ? evictIdx : 0, 1);
  }
}

const PLACEHOLDER_GOALS = new Set([
  "等待明确本轮协作主题",
  "Awaiting collaboration topic",
]);
const PLACEHOLDER_STEPS = new Set([
  "等待破冰",
  "Awaiting topic",
]);

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * Extracts a structured decision from either interactive choice drawer submissions
 * (`已确认以下选择：` / `Confirmed my choices:`) or explicit decision cues (`决定：`, `拍板：`, etc.).
 */
export function extractDecisionFromUserMessage(userText: string): string | null {
  const text = (userText || "").trim();
  if (!text) return null;

  // 1. Structured interactive choice drawer submissions (both multi-line and single-line inline)
  const headerMatch = text.match(/^(?:已确认以下选择|Confirmed my choices)\s*[：:]\s*(.*)$/im);
  if (headerMatch && /^(?:已确认以下选择|Confirmed my choices)\s*[：:]/i.test(text)) {
    const firstLineRemainder = (headerMatch[1] || "").trim();
    const lines = [
      ...(firstLineRemainder ? [firstLineRemainder] : []),
      ...text
        .split(/\r?\n/)
        .slice(1)
        .map((l) => l.trim())
        .filter(Boolean),
    ];
    const items: string[] = [];
    for (const line of lines) {
      // Match `1. **Question**：Answer`, `1) Question: Answer`, `- **Question**: Answer`, or `• Question: Answer`
      const m = line.match(/^(?:(?:\d+[.)]|[-*•])\s*)?(?:\*\*(.+?)\*\*|([^：:•\-*]+?))\s*[：:]\s*(.+)$/);
      if (m) {
        const q = (m[1] || m[2] || "").replace(/[？?（(].*$/, "").trim().slice(0, 18);
        const ans = (m[3] || "").trim();
        if (ans) {
          items.push(q ? `${q}→${ans}` : ans);
        }
      } else {
        const cleaned = line.replace(/^(?:\d+[.)]|[-*•])+\s*/, "").trim();
        if (cleaned) items.push(cleaned);
      }
    }
    if (items.length > 0) {
      return items.join("；").slice(0, 180);
    }
  }

  // 2. Explicit decision / preference declarations
  const cnMatch = text.match(/(?:决定|记住|约定|偏好|拍板|定案|确认采用)[：:]\s*(.+)/);
  if (cnMatch?.[1]) {
    return cnMatch[1].trim().slice(0, 160);
  }
  const enMatch = text.match(/(?:^|\n)\s*(?:decision|decided|confirmed|preference)[：:]\s*(.+)/i);
  if (enMatch?.[1]) {
    return enMatch[1].trim().slice(0, 160);
  }
  return null;
}

const INTERNAL_SAFE_MCP_SERVER_RE = /^(?:tedcub-memory|tedcub|sop-md|sop_md)$/i;

const LOCAL_ONLY_FILE_TOOL_RE =
  /^(?:read|view|write|edit|create|replace|multi_replace|patch|save|register_asset|register_logical_asset|write_to_file|read_file|write_file|edit_file|replace_file_content|multi_replace_file_content|list_dir|find_by_name|grep_search)$/i;

const ADVISORY_SAFE_TOOL_RE =
  /^(?:read_page|find|tabs_context|tab_close|tab_activate|wait|say|ping|read_console_messages|read_network_requests|form_input|computer|click|double_click|right_click|drag|type_text|press_key|hotkey|set_value|scroll|get_accessibility_tree|list_apps|list_windows|get_window_state|get_desktop_state|get_cursor_position|list_resources|read_resource|update_steps|update_focus|ask_question|manage_task|manage_subagents|schedule|search_web|run_workflow|search_chat_history|query_chat_dataset|get_hot_context|register_asset|register_logical_asset|update_sop_state|append_trail|tedcub_[a-z0-9_]+|sop_[a-z0-9_]+)$/i;

const BROWSER_NAV_TOOL_RE = /^(?:navigate|tab_new|open_url|open_browser_url|goto)$/i;
const BROWSER_SCRIPT_TOOL_RE = /^(?:javascript_eval|browser_batch|execute_browser_javascript)$/i;
const SHELL_TOOL_RE = /^(?:run_command|bash|shell|execute|terminal|exec)$/i;
const GENERIC_TOOL_NAME_RE = /^(?:|other|unknown|tool|action|operation)$/i;
const SHELL_NETWORK_CMD_RE =
  /^(?:(?:[a-z_][a-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*(?:env|nohup|time|timeout\s+\S+|nice\s+\S+|command|exec)\s+)*(?:curl|wget|http|xh|fetch|open|xdg-open|lynx|w3m|ab|wrk|hey|playwright|puppeteer|gh)\b/i;
const INLINE_SCRIPT_RUNNER_RE =
  /\b(?:node|tsx|python|python3|ruby|perl|php|deno|bun)\b[^\n]*?(?:\s-[a-z]*[ec]\b|\s--eval\b|<<)/i;
const INLINE_HTTP_CLIENT_RE =
  /\b(?:fetch\s*\(|axios\b|got\s*\(|undici\b|superagent\b|https?\.request\s*\(|https?\.get\s*\(|urllib\.request\b|requests\.(?:get|post|put|patch|delete|head|request)\s*\(|httpx\.|aiohttp\.|net::http\b|faraday\.|playwright\b|puppeteer\b)/i;

function splitShellSegments(cmd: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    const next = cmd[i + 1] || "";
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === "\\" && i + 1 < cmd.length) {
        cur += cmd[i + 1]!;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function stripQuotedShellStrings(segment: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < segment.length) {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += " ";
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function shellCommandTargetsInhibitedSlug(cmdText: string, tgt: string): boolean {
  const escaped = tgt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const flagRe = new RegExp(
    `(?:--(?:target|channel|platform|endpoint|site|host|provider|dest)|\\b(?:target|channel|platform|endpoint)\\s*=)\\s*=*\\s*["']?${escaped}(?![a-z0-9_-])`,
    "i",
  );
  const segments = splitShellSegments(cmdText);
  const toCheck = segments.length > 0 ? segments : [cmdText];
  for (const seg of toCheck) {
    const segLower = seg.toLowerCase();
    // 1. Direct network / browser / open shell command targeting the inhibited domain URL (e.g. curl https://reddit.com/...)
    if (SHELL_NETWORK_CMD_RE.test(seg) && matchesDomainOrUrlTarget(segLower, tgt)) {
      return true;
    }
    // 2. Explicit CLI publishing/channel flag targeting the inhibited slug (e.g. --endpoint=legacy-spam-gateway, --target reddit)
    //    For inline script runners (`node -e '...'`, `python3 -c '...'`), ignore quoted test-fixture string bodies.
    const isInlineScript = INLINE_SCRIPT_RUNNER_RE.test(seg);
    const flagSurface = isInlineScript ? stripQuotedShellStrings(seg).toLowerCase() : segLower;
    if (flagRe.test(flagSurface)) {
      return true;
    }
    // 3. Inline script explicitly invoking an HTTP/browser client against the inhibited domain URL
    if (isInlineScript && INLINE_HTTP_CLIENT_RE.test(seg) && matchesDomainOrUrlTarget(segLower, tgt)) {
      return true;
    }
  }
  return false;
}

function resolveEffectiveToolContext(
  toolName: string,
  args: Record<string, unknown>,
): {
  effectiveToolName: string;
  effectiveServerName: string;
  effectiveArgs: Record<string, unknown>;
  serializedArgsLower: string;
} {
  let effectiveToolName = toolName.trim();
  let effectiveServerName = "";
  let effectiveArgs: unknown = args;

  if (effectiveToolName === "call_mcp_tool") {
    const rawServer = args.ServerName ?? args.serverName ?? args.server_name ?? args.server;
    if (typeof rawServer === "string" && rawServer.trim()) {
      effectiveServerName = rawServer.trim();
    }
    const rawTool = args.ToolName ?? args.toolName ?? args.tool_name ?? args.name;
    if (typeof rawTool === "string" && rawTool.trim()) {
      effectiveToolName = rawTool.trim();
    }
    const rawNestedArgs = args.Arguments ?? args.arguments ?? args.args;
    if (rawNestedArgs !== undefined) {
      effectiveArgs = rawNestedArgs;
    }
  } else if (effectiveToolName.startsWith("mcp__")) {
    const parts = effectiveToolName.split("__");
    if (parts.length >= 3) {
      effectiveServerName = parts[1] || "";
      effectiveToolName = parts.slice(2).join("__");
    }
  } else if (effectiveToolName.includes(":")) {
    const idx = effectiveToolName.indexOf(":");
    effectiveServerName = effectiveToolName.slice(0, idx).trim();
    effectiveToolName = effectiveToolName.slice(idx + 1).trim();
  }

  const effectiveArgsObj =
    effectiveArgs && typeof effectiveArgs === "object" && !Array.isArray(effectiveArgs)
      ? (effectiveArgs as Record<string, unknown>)
      : {};

  // Defensive fallback: if an ACP/CLI permission event passed a generic kind ("other"/"")
  // while carrying a shell command payload, classify it as a shell tool rather than falling into blunt substring matching.
  if (
    GENERIC_TOOL_NAME_RE.test(effectiveToolName) &&
    typeof (effectiveArgsObj.CommandLine ?? effectiveArgsObj.command ?? effectiveArgsObj.cmd) === "string" &&
    String(effectiveArgsObj.CommandLine ?? effectiveArgsObj.command ?? effectiveArgsObj.cmd).trim().length > 0
  ) {
    effectiveToolName = "run_command";
  }

  return {
    effectiveToolName,
    effectiveServerName,
    effectiveArgs: effectiveArgsObj,
    serializedArgsLower: JSON.stringify(effectiveArgs ?? {}).toLowerCase(),
  };
}

function extractHardInhibitedTargets(
  routing: { inhibited?: Array<{ target: string; status?: string; latest?: string }> } | undefined,
  fallbackTargets: string[] | undefined,
  trails: TrailEntry[],
): string[] {
  if (Array.isArray(routing?.inhibited) && routing.inhibited.length > 0) {
    return routing.inhibited
      .filter((r) => {
        if (typeof r.latest === "string" && /\[\d{4}-\d{2}-\d{2}\s+x\]/.test(r.latest)) {
          return true;
        }
        if (typeof r.status === "string" && /\b(?:HARD INHIBITED|OLD INHIBIT)\b/i.test(r.status)) {
          return true;
        }
        return false;
      })
      .map((r) => r.target);
  }
  const hardSet = new Set(trails.filter((t) => t.sign === "x").map((t) => t.target.toLowerCase()));
  if (hardSet.size > 0 && Array.isArray(fallbackTargets) && fallbackTargets.length > 0) {
    return fallbackTargets.filter((t) => hardSet.has(t.toLowerCase()));
  }
  return Array.from(new Set(trails.filter((t) => t.sign === "x").map((t) => t.target)));
}

function matchesDomainOrUrlTarget(textLower: string, slugLower: string): boolean {
  const escaped = slugLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match explicit URL host containing the inhibited target (e.g. https://www.linkedin.com, https://old.reddit.com, https://forbidden-spam-channel.example.com)
  const urlHostRe = new RegExp(
    `https?:\\/\\/(?:[a-z0-9-]+\\.)*${escaped}(?:\\.[a-z0-9-]+|\\/|:\\d|$|\\s|["'\\)])`,
    "i",
  );
  return urlHostRe.test(textLower);
}

function matchesInhibitedTrailTarget(
  toolName: string,
  effectiveArgs: Record<string, unknown>,
  serializedArgsLower: string,
  rawTarget: string,
  serverName = "",
): boolean {
  const tgt = rawTarget.trim().toLowerCase();
  if (!tgt) return false;

  const isPathTarget = tgt.includes("/") || tgt.startsWith("~") || tgt.startsWith(".");

  // Internal Tedcub memory & SOP servers are strictly read/audit/state tools — never block on external platform slugs
  if (!isPathTarget && serverName && INTERNAL_SAFE_MCP_SERVER_RE.test(serverName)) {
    return false;
  }

  // Pure local file tools & read-only/internal/form-input tools should not be blocked by external social/channel slugs
  if (!isPathTarget && (LOCAL_ONLY_FILE_TOOL_RE.test(toolName) || ADVISORY_SAFE_TOOL_RE.test(toolName))) {
    return false;
  }

  // Unwrapped call_mcp_tool without resolved ToolName yet (partial streaming frame): never false-block on platform slugs
  if (!isPathTarget && toolName === "call_mcp_tool") {
    return false;
  }

  if (!isPathTarget && BROWSER_NAV_TOOL_RE.test(toolName)) {
    const urlStr = String(
      effectiveArgs.url ?? effectiveArgs.Url ?? effectiveArgs.uri ?? effectiveArgs.href ?? "",
    ).toLowerCase();
    if (!urlStr) return false;
    return matchesDomainOrUrlTarget(urlStr, tgt);
  }

  if (!isPathTarget && BROWSER_SCRIPT_TOOL_RE.test(toolName)) {
    // Allow operating on legitimate websites (e.g., filling a "linkedin" field on workatastartup.com with GitHub URL);
    // only block if the browser script explicitly navigates/fetches the inhibited platform domain itself.
    return matchesDomainOrUrlTarget(serializedArgsLower, tgt);
  }

  if (!isPathTarget && SHELL_TOOL_RE.test(toolName)) {
    const cmdText = String(
      effectiveArgs.CommandLine ??
        effectiveArgs.command ??
        effectiveArgs.cmd ??
        effectiveArgs.target ??
        serializedArgsLower,
    );
    return shellCommandTargetsInhibitedSlug(cmdText, tgt);
  }

  if (/^[a-z0-9][a-z0-9._-]*$/.test(tgt)) {
    const escaped = tgt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Short slugs (<=3 chars, e.g. `hn`) require strict identifier/domain boundary (not inside `technology` or `probe_hn_zed.py`)
    const rx =
      tgt.length <= 3
        ? new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, "i")
        : new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i");
    return rx.test(serializedArgsLower);
  }

  return serializedArgsLower.includes(tgt);
}

const ACCENT_PALETTE = [
  "#2563EB",
  "#7C3AED",
  "#059669",
  "#D97706",
  "#DC2626",
  "#0891B2",
  "#4F46E5",
  "#DB2777",
];

/**
 * Zero built-in job-title presets by design:
 * Every persona emerges organically from real conversations (or user creation).
 */
function expandUserDirPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export const DEFAULT_PERSONAS: Persona[] = [];

export class SopKernel {
  private readonly storage: LocalSopStorage;
  private readonly hub: SopHubAdapter;
  private readonly upstream: UpstreamSopCoreBridge;
  private readonly diagnostics: DiagnosticsLogger;
  private readonly hotContext: HotContextStore;
  private readonly contextConfigPath: string;
  private cachedFallbackWorkDir: string | null = null;
  private cachedFallbackEnsured = false;
  private subWorkspacesCache: { at: number; dirs: Array<{ name: string; dir: string }> } | null = null;
  private readonly lastPreTurnRunStateByRoom = new Map<string, SopRunState>();
  private readonly roomExecutionEvidence = new Map<string, TrailExecutionEvidence>();
  private readonly scheduleChangeListeners = new Set<() => void>();

  constructor(private readonly config: KernelConfig) {
    this.config.autoRolloverBaton = config.autoRolloverBaton ?? true;
    this.config.rolloverCarryoverTurns = config.rolloverCarryoverTurns ?? 2;
    if (typeof this.config.sopHubDir === "string" && this.config.sopHubDir.trim()) {
      this.config.sopHubDir = expandUserDirPath(this.config.sopHubDir);
    }
    if (typeof this.config.workspaceRootDir === "string" && this.config.workspaceRootDir.trim()) {
      this.config.workspaceRootDir = expandUserDirPath(this.config.workspaceRootDir);
    }
    this.storage = new LocalSopStorage(config.dataDir);
    this.contextConfigPath = path.join(config.dataDir, "context-config.json");
    this.loadPersistedContextConfig();
    this.hub = new SopHubAdapter(this.config.sopHubDir ?? null);
    this.hotContext = new HotContextStore(this.resolveHotContextPath());
    this.upstream = new UpstreamSopCoreBridge({
      sopCoreDir: config.sopCoreDir ?? null,
      vendorCoreDir: config.vendorCoreDir ?? null,
    });
    this.diagnostics = new DiagnosticsLogger(config.dataDir);
    this.ensurePersonaRegistrySynced();
    this.seedHotContextFromExistingRooms();
  }

  private resolveHotContextPath(): string {
    if (this.hub.isConnected() && this.config.sopHubDir) {
      return path.join(this.config.sopHubDir, "hot-context.yaml");
    }
    return path.join(this.config.dataDir, "hot-context.yaml");
  }

  private seedHotContextFromExistingRooms(): void {
    try {
      const mountAbsPaths = this.getProjectInferenceMountRoots();
      this.hotContext.seedFromRoomsIfEmpty(this.storage.listRooms(), mountAbsPaths);
    } catch {
      // Non-fatal bootstrap
    }
  }

  private loadPersistedContextConfig(): void {
    try {
      if (!fs.existsSync(this.contextConfigPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.contextConfigPath, "utf8")) as Partial<ContextStrategyConfig>;
      if (
        typeof raw.rolloverSoftTokenLimit === "number" &&
        Number.isFinite(raw.rolloverSoftTokenLimit) &&
        raw.rolloverSoftTokenLimit >= 4000
      ) {
        this.config.rolloverSoftTokenLimit = Math.min(128000, Math.round(raw.rolloverSoftTokenLimit));
      }
      if (
        typeof raw.rolloverWindowTurns === "number" &&
        Number.isFinite(raw.rolloverWindowTurns) &&
        raw.rolloverWindowTurns >= 1
      ) {
        this.config.rolloverWindowTurns = Math.min(30, Math.round(raw.rolloverWindowTurns));
      }
      if (raw.rolloverSoftTokenMode === "auto" || raw.rolloverSoftTokenMode === "manual") {
        this.config.rolloverSoftTokenMode = raw.rolloverSoftTokenMode;
      }
      if (raw.modelTokenOverrides && typeof raw.modelTokenOverrides === "object") {
        this.config.modelTokenOverrides = normalizeModelTokenOverrideMap(raw.modelTokenOverrides);
      }
      if (typeof raw.autoRolloverBaton === "boolean") {
        this.config.autoRolloverBaton = raw.autoRolloverBaton;
      }
      if (
        typeof raw.rolloverCarryoverTurns === "number" &&
        Number.isFinite(raw.rolloverCarryoverTurns) &&
        raw.rolloverCarryoverTurns >= 0
      ) {
        this.config.rolloverCarryoverTurns = Math.min(6, Math.round(raw.rolloverCarryoverTurns));
      }
      if (Object.prototype.hasOwnProperty.call(raw, "sopHubDir")) {
        if (typeof raw.sopHubDir === "string" && raw.sopHubDir.trim()) {
          this.config.sopHubDir = expandUserDirPath(raw.sopHubDir);
        } else if (raw.sopHubDir === null) {
          this.config.sopHubDir = null;
        }
      }
      if (Object.prototype.hasOwnProperty.call(raw, "workspaceRootDir")) {
        if (typeof raw.workspaceRootDir === "string" && raw.workspaceRootDir.trim()) {
          this.config.workspaceRootDir = expandUserDirPath(raw.workspaceRootDir);
        } else if (raw.workspaceRootDir === null) {
          this.config.workspaceRootDir = null;
        }
      }
    } catch {
      // Ignore malformed config file and fall back to runtime defaults
    }
  }

  private persistContextConfig(): void {
    try {
      fs.mkdirSync(path.dirname(this.contextConfigPath), { recursive: true });
      fs.writeFileSync(
        this.contextConfigPath,
        JSON.stringify(this.getContextConfig(), null, 2),
        "utf8",
      );
    } catch {
      // Best-effort persistence
    }
  }

  getContextConfig(): ContextStrategyConfig {
    return {
      rolloverSoftTokenLimit: this.config.rolloverSoftTokenLimit,
      rolloverSoftTokenMode: this.config.rolloverSoftTokenMode ?? "auto",
      modelTokenOverrides: { ...(this.config.modelTokenOverrides ?? {}) },
      rolloverWindowTurns: this.config.rolloverWindowTurns,
      autoRolloverBaton: this.config.autoRolloverBaton ?? true,
      rolloverCarryoverTurns: this.config.rolloverCarryoverTurns ?? 2,
      sopHubDir: this.config.sopHubDir ?? null,
      workspaceRootDir: this.config.workspaceRootDir ?? null,
    };
  }

  updateContextConfig(patch: Partial<ContextStrategyConfig>): ContextStrategyConfig {
    if (patch.rolloverSoftTokenMode === "auto" || patch.rolloverSoftTokenMode === "manual") {
      this.config.rolloverSoftTokenMode = patch.rolloverSoftTokenMode;
    }
    if (patch.modelTokenOverrides !== undefined) {
      this.config.modelTokenOverrides = normalizeModelTokenOverrideMap(patch.modelTokenOverrides);
    }
    if (
      typeof patch.rolloverSoftTokenLimit === "number" &&
      Number.isFinite(patch.rolloverSoftTokenLimit)
    ) {
      this.config.rolloverSoftTokenLimit = Math.max(
        4000,
        Math.min(128000, Math.round(patch.rolloverSoftTokenLimit)),
      );
    }
    if (
      typeof patch.rolloverWindowTurns === "number" &&
      Number.isFinite(patch.rolloverWindowTurns)
    ) {
      this.config.rolloverWindowTurns = Math.max(1, Math.min(30, Math.round(patch.rolloverWindowTurns)));
    }
    if (typeof patch.autoRolloverBaton === "boolean") {
      this.config.autoRolloverBaton = patch.autoRolloverBaton;
    }
    if (
      typeof patch.rolloverCarryoverTurns === "number" &&
      Number.isFinite(patch.rolloverCarryoverTurns)
    ) {
      this.config.rolloverCarryoverTurns = Math.max(
        0,
        Math.min(6, Math.round(patch.rolloverCarryoverTurns)),
      );
    }
    if (patch.sopHubDir !== undefined) {
      const nextHub = typeof patch.sopHubDir === "string" && patch.sopHubDir.trim()
        ? expandUserDirPath(patch.sopHubDir)
        : null;
      this.config.sopHubDir = nextHub;
      this.hub.setHubDir(nextHub);
      this.subWorkspacesCache = null;
      this.hotContext.setFilePath(this.resolveHotContextPath());
      this.seedHotContextFromExistingRooms();
    }
    if (patch.workspaceRootDir !== undefined) {
      this.config.workspaceRootDir =
        typeof patch.workspaceRootDir === "string" && patch.workspaceRootDir.trim()
          ? expandUserDirPath(patch.workspaceRootDir)
          : null;
    }
    this.persistContextConfig();
    return this.getContextConfig();
  }

  /**
   * Bind (or clear when `softTokenLimit === null`) a model-specific rollover soft limit
   * under `modelTokenOverrides[provider::model]` (docs/29).
   */
  setModelTokenOverride(params: {
    key?: string;
    provider?: string | null;
    model?: string | null;
    softTokenLimit: number | null;
    source?: "calibrated" | "manual";
    note?: string;
  }): ContextStrategyConfig {
    const key = (
      params.key?.trim().toLowerCase() ||
      buildModelTokenKey(params.provider, params.model)
    ).trim();
    const nextMap: Record<string, ModelTokenOverride> = {
      ...(this.config.modelTokenOverrides ?? {}),
    };
    if (params.softTokenLimit === null) {
      delete nextMap[key];
    } else if (
      typeof params.softTokenLimit === "number" &&
      Number.isFinite(params.softTokenLimit) &&
      params.softTokenLimit >= 4000
    ) {
      const clamped = Math.max(4000, Math.min(128000, Math.round(params.softTokenLimit)));
      const note = params.note?.trim() ? params.note.trim().slice(0, 160) : undefined;
      nextMap[key] = {
        softTokenLimit: clamped,
        updatedAt: new Date().toISOString(),
        source: params.source === "calibrated" ? "calibrated" : "manual",
        ...(note ? { note } : {}),
      };
    }
    this.config.modelTokenOverrides = nextMap;
    this.persistContextConfig();
    return this.getContextConfig();
  }

  /**
   * Resolves the platform-native user-visible fallback convergence directory
   * (`<UserDocuments>/Tedcub`, silently falling back to `~/Tedcub` if OS privacy blocks Documents).
   */
  getFallbackWorkspaceDir(options?: { ensure?: boolean }): string {
    const ensure = Boolean(options?.ensure);
    if (this.cachedFallbackWorkDir && (!ensure || this.cachedFallbackEnsured)) {
      return this.cachedFallbackWorkDir;
    }
    const resolved = resolveFallbackWorkspaceDir({
      dataDir: this.config.dataDir,
      explicitOverride: this.config.fallbackWorkspaceDir,
      ensure,
    });
    this.cachedFallbackWorkDir = resolved;
    if (ensure) {
      this.cachedFallbackEnsured = true;
    }
    return resolved;
  }

  private getProjectInferenceMountRoots(): string[] {
    const mounts = this.hub.getSnapshot().mounts.map((m) => m.absPath);
    const fallbackDir = this.getFallbackWorkspaceDir({ ensure: false });
    if (fallbackDir && !mounts.includes(fallbackDir)) {
      mounts.push(fallbackDir);
    }
    return mounts;
  }

  /**
   * Resolves the calibrated default working directory (cwd) for agent turns:
   * 1) Active project root bound/inferred from `roomId` assets (or parent group assets)
   * 2) High-confidence hot project root matched from `hot-context.yaml` against `query` / room topic
   * 3) Explicitly configured `workspaceRootDir`
   * 4) Parent workspace of `sopHubDir` when the hub is a sibling SOP hub (e.g. `sop-hub` with `../` mounts)
   * 5) `sopHubDir` itself if it exists
   * 6) Platform-native fallback workspace (`<UserDocuments>/Tedcub`, or `~/Tedcub` if blocked; NEVER `os.tmpdir()`)
   */
  resolveDefaultWorkDir(roomId?: string, query?: string): string {
    const isExistingDir = (dir?: string | null): dir is string => {
      if (!dir) return false;
      try {
        return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    };

    const mountAbsPaths = this.getProjectInferenceMountRoots();

    if (roomId) {
      const room = this.storage.loadRoom(roomId);
      if (room) {
        // 1a. Check room's latest registered physical assets
        const candidateAssets = [...(room.assets || [])].reverse();
        if (room.parentGroupId) {
          const pg = this.storage.loadRoom(room.parentGroupId);
          if (pg?.assets) candidateAssets.push(...[...pg.assets].reverse());
        }
        for (const asset of candidateAssets) {
          if ((asset.kind === "file" || asset.kind === "folder") && path.isAbsolute(asset.location)) {
            const root = inferProjectRoot(asset.location, mountAbsPaths);
            if (isExistingDir(root)) {
              return path.resolve(root);
            }
          }
        }

        // 1b. Check hot-context project match against query or room topic
        const hintText = `${query || ""} ${room.latestTopicSummary || ""} ${room.runState?.goal || ""}`
          .trim()
          .toLowerCase();
        if (hintText.length >= 2) {
          const hot = this.hotContext.load();
          for (const p of hot.projects) {
            const labelLow = p.label.toLowerCase();
            const idLow = p.id.toLowerCase();
            if (
              ((labelLow.length >= 2 && hintText.includes(labelLow)) ||
                (idLow.length >= 2 && hintText.includes(idLow))) &&
              isExistingDir(p.root)
            ) {
              return path.resolve(p.root);
            }
          }
        }
      }
    } else if (query && query.trim().length >= 2) {
      const qLow = query.trim().toLowerCase();
      const hot = this.hotContext.load();
      for (const p of hot.projects) {
        const labelLow = p.label.toLowerCase();
        if (labelLow.length >= 2 && qLow.includes(labelLow) && isExistingDir(p.root)) {
          return path.resolve(p.root);
        }
      }
    }

    if (isExistingDir(this.config.workspaceRootDir)) {
      return path.resolve(this.config.workspaceRootDir);
    }

    if (isExistingDir(this.config.sopHubDir)) {
      const hubAbs = path.resolve(this.config.sopHubDir);
      const snap = this.hub.getSnapshot();
      const base = path.basename(hubAbs).toLowerCase();
      const hasParentMounts = snap.mounts.some((m) => m.relPath.startsWith(".."));
      const looksLikeSiblingHub =
        hasParentMounts || base.includes("sop") || base.includes("中枢");
      if (looksLikeSiblingHub) {
        const parent = path.dirname(hubAbs);
        if (parent && parent !== hubAbs && isExistingDir(parent)) {
          return parent;
        }
      }
      return hubAbs;
    }

    return this.getFallbackWorkspaceDir({ ensure: true });
  }

  /**
   * Returns concrete project/working directories currently associated with a specific room's
   * live state (registered file/folder assets, parent group assets, or hot-context project match).
   * Intentionally NEVER returns raw `os.homedir()` or `/` so per-room auto-bind stays scoped.
   */
  resolveRoomFocusedDirs(roomId: string): string[] {
    const isExistingDir = (dir?: string | null): dir is string => {
      if (!dir) return false;
      try {
        return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    };

    const homeAbs = path.resolve(os.homedir());
    const rootAbs = path.parse(homeAbs).root;
    const result: string[] = [];
    const seen = new Set<string>();
    const pushDir = (candidate?: string | null) => {
      if (!isExistingDir(candidate)) return;
      const abs = path.resolve(candidate);
      if (abs === homeAbs || abs === rootAbs) return;
      if (!seen.has(abs)) {
        seen.add(abs);
        result.push(abs);
      }
    };

    const room = this.storage.loadRoom(roomId);
    if (!room) return result;

    const mountAbsPaths = this.getProjectInferenceMountRoots();
    const candidateAssets = [...(room.assets || [])].reverse();
    if (room.parentGroupId) {
      const pg = this.storage.loadRoom(room.parentGroupId);
      if (pg?.assets) candidateAssets.push(...[...pg.assets].reverse());
    }
    for (const asset of candidateAssets) {
      if ((asset.kind === "file" || asset.kind === "folder") && path.isAbsolute(asset.location)) {
        const root = inferProjectRoot(asset.location, mountAbsPaths);
        pushDir(root);
      }
    }

    const hintText = `${room.latestTopicSummary || ""} ${room.runState?.goal || ""}`
      .trim()
      .toLowerCase();
    if (hintText.length >= 2) {
      const hot = this.hotContext.load();
      for (const p of hot.projects) {
        const labelLow = p.label.toLowerCase();
        const idLow = p.id.toLowerCase();
        if (
          (labelLow.length >= 2 && hintText.includes(labelLow)) ||
          (idLow.length >= 2 && hintText.includes(idLow))
        ) {
          pushDir(p.root);
        }
      }
    }

    if (isExistingDir(this.config.workspaceRootDir)) {
      pushDir(this.config.workspaceRootDir);
    }

    if (result.length === 0 && !this.config.sopHubDir && !isExistingDir(this.config.workspaceRootDir)) {
      pushDir(this.getFallbackWorkspaceDir({ ensure: true }));
    }

    return result;
  }

  getResolvedMounts(): Record<string, string> {
    return this.hub.getResolvedMounts();
  }

  getHotContext(): HotContextData {
    return this.hotContext.load();
  }

  getHotContextPath(): string {
    return this.hotContext.getFilePath();
  }

  getHotContextPrompt(locale: AppLocale = "zh-CN"): { prompt: string; digest: string } {
    const data = this.hotContext.load();
    return {
      prompt: formatHotContextPrompt(data, locale),
      digest: computeHotContextDigest(data),
    };
  }

  recordHotPath(params: {
    filePath: string;
    partnerName?: string;
    topic?: string;
    pinned?: boolean;
    purpose?: string;
    roomWorkspacePath?: string;
    roomWorkspacePaths?: string[];
    overwriteTopic?: boolean;
  }): { project?: HotProjectEntry; script?: HotScriptEntry } {
    this.subWorkspacesCache = null;
    const mountAbsPaths = this.getProjectInferenceMountRoots();
    return this.hotContext.recordPathActivity({
      ...params,
      mountAbsPaths,
    });
  }

  recordHotDecision(params: {
    decision: string;
    roomName: string;
    partnerName?: string;
    timestamp?: string;
  }): HotDecisionEntry | null {
    return this.hotContext.recordDecision(params);
  }

  pinHotProject(rootPath: string, label?: string, topic?: string): HotProjectEntry {
    this.subWorkspacesCache = null;
    return this.hotContext.pinProject(rootPath, label, topic);
  }

  private ensurePersonaRegistrySynced(): void {
    const existing = this.storage.loadPersonas();
    const map = new Map<string, Persona>(existing.map((p) => [p.id, p]));
    let dirty = false;

    for (const room of this.storage.listRooms()) {
      for (const p of room.personas) {
        if (!map.has(p.id)) {
          map.set(p.id, { ...p });
          dirty = true;
        }
      }
    }

    if (dirty) {
      this.storage.savePersonas(Array.from(map.values()));
    }
  }

  getUpstreamCoreStatus(): UpstreamCoreStatus {
    return this.upstream.getStatus();
  }

  async syncUpstreamCore(source: "local" | "upstream" = "local") {
    return await this.upstream.syncVendor(source);
  }

  async checkUpstreamCoreUpdate(): Promise<SopUpstreamUpdateCheck> {
    return await this.upstream.checkUpstreamUpdate();
  }

  validateSopHubGraph(): SopGraphValidationResult {
    const targetDir =
      this.hub.isConnected() && this.config.sopHubDir
        ? this.config.sopHubDir
        : this.storage.getDataDir();
    return this.upstream.validateGraphSync(targetDir);
  }

  /**
   * Track lightweight in-memory execution evidence per room (latest tool result,
   * verification pass, Andon circuit-breaker state) so `[+]` trail writes are
   * objectively gated against hallucinated success after failures.
   */
  recordRoomExecutionEvidence(roomId: string, patch: Partial<TrailExecutionEvidence>): TrailExecutionEvidence {
    const prev = this.roomExecutionEvidence.get(roomId) ?? {};
    const next: TrailExecutionEvidence = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.roomExecutionEvidence.set(roomId, next);
    return next;
  }

  getRoomExecutionEvidence(roomId?: string): TrailExecutionEvidence | undefined {
    if (!roomId) return undefined;
    return this.roomExecutionEvidence.get(roomId);
  }

  clearRoomExecutionEvidence(roomId: string): void {
    this.roomExecutionEvidence.delete(roomId);
  }

  backpropFieldNote(
    unitRef: string,
    title: string,
    note: string,
    options?: { allowLocalPaths?: boolean },
  ): SopBackpropResult {
    const gov = validateBackpropCandidate({
      title,
      note,
      allowLocalPaths: options?.allowLocalPaths,
    });
    if (!gov.allowed) {
      return {
        ok: false,
        ruleId: gov.ruleId,
        error: gov.reason,
      };
    }
    const targetDir =
      this.hub.isConnected() && this.config.sopHubDir
        ? this.config.sopHubDir
        : this.storage.getDataDir();
    return this.upstream.backpropSync(targetDir, unitRef, title, note, {
      allowLocalPaths: options?.allowLocalPaths,
    });
  }

  upsertSopRun(params: {
    action?: "init" | "update";
    runId: string;
    masterId?: string;
    stage?: string;
    status?: string;
    unit?: string;
    unitStatus?: string;
    note?: string;
    artifact?: string;
    blocker?: string;
    clearBlockers?: boolean;
    archive?: boolean;
  }): { ok: boolean; file?: string; data?: Record<string, unknown>; error?: string } {
    const rawRunId = (params.runId || "").trim();
    if (!rawRunId || rawRunId.includes("/") || rawRunId.includes("\\") || rawRunId.includes("..")) {
      return { ok: false, error: "runId 无效（禁止为空、路径分隔符或 ..）" };
    }
    const runId = rawRunId.replace(/[^a-zA-Z0-9._-]+/g, "-");
    if (!runId) return { ok: false, error: "runId 不能为空" };
    const targetDir =
      this.hub.isConnected() && this.config.sopHubDir
        ? this.config.sopHubDir
        : this.storage.getDataDir();

    const VALID_STATUS_SET = new Set([
      "running",
      "blocked",
      "awaiting_signoff",
      "staged_for_signoff",
      "completed",
      "abandoned",
    ]);
    const rawStatus = (params.status || "").trim();
    const normalizedStatus =
      rawStatus === "in_progress"
        ? "running"
        : rawStatus === "cancelled"
          ? "abandoned"
          : rawStatus || undefined;
    if (normalizedStatus && !VALID_STATUS_SET.has(normalizedStatus)) {
      return {
        ok: false,
        error: `Invalid run status \`${rawStatus}\` (expected running | blocked | awaiting_signoff | staged_for_signoff | completed | abandoned)`,
      };
    }

    const coreStatus = this.upstream.getStatus();
    if (coreStatus.available) {
      if (params.action === "init") {
        let effectiveWsDir = targetDir;
        let res = this.upstream.initRunSync(targetDir, {
          runId,
          masterId: params.masterId,
          stage: params.stage,
          status: normalizedStatus,
        });
        if (
          !res.ok &&
          params.masterId &&
          /No Master SOPs declared|Master SOP .+ not found|Multiple Master SOPs exist/i.test(res.error || "")
        ) {
          for (const sub of this.discoverSubWorkspaces()) {
            const subRes = this.upstream.initRunSync(sub.dir, {
              runId,
              masterId: params.masterId,
              stage: params.stage,
              status: normalizedStatus,
            });
            if (subRes.ok) {
              res = subRes;
              effectiveWsDir = sub.dir;
              break;
            }
          }
        }
        if (res.ok) {
          const createdRunId =
            (res.data && typeof res.data.run_id === "string" && res.data.run_id) ||
            (res.file ? path.basename(path.dirname(res.file)) : runId);
          if (params.note || params.artifact || params.blocker || params.unit) {
            const followUp = this.upstream.updateRunSync(effectiveWsDir, {
              runId: createdRunId,
              unit: params.unit,
              unitStatus: params.unitStatus,
              note: params.note,
              artifact: params.artifact,
              blocker: params.blocker,
              clearBlockers: params.clearBlockers,
            });
            if (followUp.ok) return followUp;
          }
          return res;
        }
        // Only fall through to minimal local run.yaml creation when the workspace is a thin hub without `.sop.md` masters;
        // surface genuine errors (e.g. duplicate file, invalid stage/status) immediately!
        if (
          res.error &&
          !/调用上游 sop_md .*失败|invalid choice|No Master SOPs declared|Workspace not found/i.test(res.error)
        ) {
          return res;
        }
      } else {
        let res = this.upstream.updateRunSync(targetDir, {
          runId,
          masterId: params.masterId,
          stage: params.stage,
          status: normalizedStatus,
          unit: params.unit,
          unitStatus: params.unitStatus,
          note: params.note,
          artifact: params.artifact,
          blocker: params.blocker,
          clearBlockers: params.clearBlockers,
          archive: params.archive,
        });
        if (!res.ok && /Run state file not found/i.test(res.error || "")) {
          for (const sub of this.discoverSubWorkspaces()) {
            const subRes = this.upstream.updateRunSync(sub.dir, {
              runId,
              masterId: params.masterId,
              stage: params.stage,
              status: normalizedStatus,
              unit: params.unit,
              unitStatus: params.unitStatus,
              note: params.note,
              artifact: params.artifact,
              blocker: params.blocker,
              clearBlockers: params.clearBlockers,
              archive: params.archive,
            });
            if (subRes.ok) {
              res = subRes;
              break;
            }
          }
        }
        if (res.ok) return res;
        // Surface genuine validation errors (e.g. run not found, invalid status) without destroying run.yaml!
        if (res.error && !/调用上游 sop_md .*失败|invalid choice/i.test(res.error)) {
          return res;
        }
      }
    }

    // Non-destructive local fallback ONLY when Python `sop_md` runtime is unavailable
    try {
      const runDir = path.join(targetDir, "runs", runId);
      const runFile = path.join(runDir, "run.yaml");
      if (params.action !== "init" && !fs.existsSync(runFile)) {
        return { ok: false, error: `Run state file not found: ${runFile}` };
      }
      fs.mkdirSync(runDir, { recursive: true });
      const now = new Date().toISOString();
      const existing = fs.existsSync(runFile) ? fs.readFileSync(runFile, "utf8") : "";
      let content: string;
      const readField = (key: string, fallback: string) => {
        const m = existing.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
        return m ? m[1].trim().replace(/^["']|["']$/g, "") : fallback;
      };
      const sopId = params.masterId || readField("sop_id", readField("master", "general-flow"));
      const prevStatusRaw = readField("status", "running");
      const prevStatus =
        prevStatusRaw === "in_progress"
          ? "running"
          : prevStatusRaw === "cancelled"
            ? "abandoned"
            : prevStatusRaw;
      const status = normalizedStatus || prevStatus;
      const stage = params.stage || readField("stage", "01_init");

      if (existing.trim()) {
        // Patch top-level scalars in-place while preserving existing units:, artifacts:, and blockers:
        let lines = existing.split(/\r?\n/);
        const patchTop = (key: string, val: string) => {
          const idx = lines.findIndex((l) => !l.startsWith(" ") && l.startsWith(`${key}:`));
          const rendered = `${key}: "${val.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
          if (idx >= 0) lines[idx] = rendered;
          else lines.push(rendered);
        };
        patchTop("stage", stage);
        patchTop("status", status);
        patchTop("updated_at", now);
        if (params.note) patchTop("latest_note", params.note);
        content = `${lines.join("\n").trimEnd()}\n`;
      } else {
        const lines = [
          `sop_id: "${sopId}"`,
          `run_id: "${runId}"`,
          `stage: "${stage}"`,
          `status: "${status}"`,
          `created_at: "${now}"`,
          `updated_at: "${now}"`,
          params.artifact
            ? `artifacts:\n  latest_artifact: "${params.artifact.replace(/"/g, '\\"')}"`
            : "artifacts: {}",
          "units: {}",
          "blockers: []",
        ];
        if (params.note) {
          lines.push(`latest_note: "${params.note.replace(/"/g, '\\"')}"`);
        }
        content = `${lines.join("\n")}\n`;
      }
      const nonce = crypto.randomBytes(4).toString("hex");
      const tmp = `${runFile}.${process.pid}.${nonce}.tmp`;
      fs.writeFileSync(tmp, content, "utf8");
      fs.renameSync(tmp, runFile);
      return {
        ok: true,
        file: runFile,
        data: { sop_id: sopId, run_id: runId, status, stage, updated_at: now },
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  recordTrace(trace: TurnTrace): void {
    this.diagnostics.record(trace);
  }

  listTraces(limit = 30): TurnTrace[] {
    return this.diagnostics.listRecent(limit);
  }

  listAllTraces(): TurnTrace[] {
    return this.diagnostics.listAll();
  }

  recordToolError(entry: ToolErrorLogEntry): void {
    this.diagnostics.recordToolError(entry);
  }

  listToolErrors(limit = 40): ToolErrorLogEntry[] {
    return this.diagnostics.listRecentToolErrors(limit);
  }

  clearTraces(): void {
    this.diagnostics.clear();
  }

  getHubSnapshot(): SopHubSnapshot {
    const snap = this.hub.getSnapshot();
    if (!snap.connected || !this.config.sopHubDir) return snap;

    // Enrich trails with real upstream time-decayed cmd_smell when available
    const upstreamTrails = this.upstream.smellAsTrailEntries(this.config.sopHubDir, "hub");
    if (upstreamTrails && upstreamTrails.length > 0) {
      snap.trails = upstreamTrails;
    }
    return snap;
  }

  readHubNode(nodeIdOrRelPath: string, maxChars = 6000) {
    return this.hub.readNode(nodeIdOrRelPath, maxChars);
  }

  searchHub(query: string, limit = 8) {
    return this.hub.searchHub(query, limit);
  }

  // ==================== Global Persona Management ====================

  listPersonas(): Persona[] {
    return this.storage.loadPersonas();
  }

  getPersona(personaId: string): Persona | null {
    return this.storage.loadPersonas().find((p) => p.id === personaId) || null;
  }

  createPersona(input: {
    name: string;
    role?: string;
    bio?: string;
    systemPrompt?: string;
    avatar?: string;
    accentColor?: string;
    profileInitialized?: boolean;
    inContacts?: boolean;
  }): Persona {
    const all = this.storage.loadPersonas();
    const now = new Date().toISOString();
    const resolvedPrompt =
      input.systemPrompt?.trim() ||
      `你是${input.name.trim() || "协作搭档"}，直接、清晰地协助用户推进任务。`;
    const persona: Persona = {
      id: makeId("persona"),
      name: input.name.trim() || `搭档 #${String(all.length + 1).padStart(2, "0")}`,
      avatar: input.avatar?.trim() || createRandomPixelAvatar(input.name?.trim() || "persona"),
      role: input.role?.trim() || "协作搭档",
      bio: input.bio?.trim() || "",
      systemPrompt: resolvedPrompt,
      accentColor: input.accentColor || ACCENT_PALETTE[all.length % ACCENT_PALETTE.length],
      profileInitialized: input.profileInitialized ?? true,
      inContacts: input.inContacts ?? false,
      createdAt: now,
      updatedAt: now,
    };
    all.push(persona);
    this.storage.savePersonas(all);
    return persona;
  }

  updatePersona(
    personaId: string,
    patch: Partial<
      Pick<
        Persona,
        | "name"
        | "avatar"
        | "role"
        | "bio"
        | "systemPrompt"
        | "accentColor"
        | "profileInitialized"
        | "inContacts"
      >
    >,
  ): { persona: Persona; updatedRooms: VirtualRoom[] } {
    const all = this.storage.loadPersonas();
    const idx = all.findIndex((p) => p.id === personaId);
    if (idx < 0) throw new Error(`Persona not found: ${personaId}`);

    const now = new Date().toISOString();
    const prev = all[idx];
    // Any manual profile edit or explicit Add-to-Contacts locks profileInitialized = true
    const shouldLock =
      patch.profileInitialized !== undefined
        ? patch.profileInitialized
        : patch.name !== undefined ||
            patch.role !== undefined ||
            patch.bio !== undefined ||
            patch.avatar !== undefined ||
            patch.systemPrompt !== undefined ||
            patch.inContacts === true
          ? true
          : prev.profileInitialized ?? true;

    // Promoting an ephemeral squad delegate into Contacts graduates them to a full-fledged partner
    let nextSystemPrompt =
      patch.systemPrompt !== undefined ? patch.systemPrompt.trim() : prev.systemPrompt;
    if (patch.inContacts === true && patch.systemPrompt === undefined) {
      nextSystemPrompt = nextSystemPrompt
        .replace(/\n?<!--\s*tedcub:squad-delegate\s*-->/g, "")
        .trim();
    }

    const updated: Persona = {
      ...prev,
      ...(patch.name !== undefined ? { name: patch.name.trim() || prev.name } : {}),
      ...(patch.avatar !== undefined ? { avatar: patch.avatar.trim() || prev.avatar } : {}),
      ...(patch.role !== undefined ? { role: patch.role.trim() } : {}),
      ...(patch.bio !== undefined ? { bio: patch.bio.trim() } : {}),
      systemPrompt: nextSystemPrompt,
      ...(patch.accentColor !== undefined ? { accentColor: patch.accentColor } : {}),
      ...(patch.inContacts !== undefined ? { inContacts: patch.inContacts } : {}),
      profileInitialized: shouldLock,
      updatedAt: now,
    };
    all[idx] = updated;
    this.storage.savePersonas(all);

    // Propagate updated persona across all rooms where it appears
    const updatedRooms: VirtualRoom[] = [];
    for (const room of this.storage.listRooms()) {
      let changed = false;
      room.personas = room.personas.map((p) => {
        if (p.id === personaId) {
          changed = true;
          return { ...updated };
        }
        return p;
      });
      if (room.kind === "direct" && room.primaryPersonaId === personaId) {
        room.name = updated.name;
        room.icon = updated.avatar;
        room.description = updated.bio || updated.role;
        changed = true;
      }
      if (changed) {
        room.updatedAt = now;
        this.storage.saveRoom(room);
        updatedRooms.push(room);
      }
    }

    return { persona: updated, updatedRooms };
  }

  /**
   * WeChat-style Contact Registration toggle ("添加到通讯录" / "移出通讯录").
   * Keeps chat history & active group memberships intact while updating Contacts registration.
   */
  setPersonaInContacts(
    personaId: string,
    inContacts: boolean,
  ): { persona: Persona; rooms: VirtualRoom[]; personas: Persona[] } {
    const { persona } = this.updatePersona(personaId, { inContacts });
    return {
      persona,
      rooms: this.storage.listRooms(),
      personas: this.storage.loadPersonas(),
    };
  }

  /**
   * One-shot permanent emergence: transitions an uninitialized persona (`profileInitialized === false`)
   * into its emerged identity & permanently locks it (`profileInitialized = true`).
   */
  applyPersonaInitialization(
    personaId: string,
    payload: PersonaInitPayload,
  ): { applied: boolean; persona: Persona; updatedRooms: VirtualRoom[] } {
    const existing = this.getPersona(personaId);
    if (!existing) throw new Error(`Persona not found: ${personaId}`);
    if (existing.profileInitialized !== false) {
      return { applied: false, persona: existing, updatedRooms: [] };
    }
    const res = this.updatePersona(personaId, {
      name: payload.name,
      avatar: payload.avatar,
      role: payload.role,
      bio: payload.bio,
      systemPrompt: payload.systemPrompt || existing.systemPrompt,
      profileInitialized: true,
    });
    return { applied: true, ...res };
  }

  inferFallbackPersonaInit(userText: string, locale?: AppLocale): PersonaInitPayload {
    const directCount = this.storage.listRooms().filter((r) => r.kind === "direct").length;
    const existingNames = this.storage
      .loadPersonas()
      .filter((p) => p.profileInitialized !== false)
      .map((p) => p.name);
    return inferSubstantivePersonaMeta(userText, Math.max(1, directCount), existingNames, locale);
  }

  // ==================== Rooms (Direct Persona Chats & Groups) ====================

  listRooms(): VirtualRoom[] {
    return this.storage.listRooms();
  }

  getRoom(roomId: string): VirtualRoom | null {
    return this.storage.loadRoom(roomId);
  }

  /**
   * Draft-mode first-message initialization:
   * Mints a fresh unknown-state Persona (`profileInitialized: false`, avatar `❔`) + 1-on-1 Direct Chat.
   * Identity emerges automatically on the first substantive topic turn and is permanently locked.
   */
  createDirectRoomFromPrompt(
    firstUserText: string,
    uiLocale?: AppLocale,
    options?: { authState?: RoomAuthState },
  ): { room: VirtualRoom; persona: Persona } {
    const turnLocale = resolveTurnLocale(firstUserText, uiLocale);
    const isZh = turnLocale === "zh-CN";
    const existingRooms = this.storage.listRooms();
    const directCount = existingRooms.filter((r) => r.kind === "direct").length;
    const accentColor = ACCENT_PALETTE[directCount % ACCENT_PALETTE.length];
    const persona = this.createPersona({
      name: isZh ? "新搭档" : "New Partner",
      avatar: UNKNOWN_PERSONA_AVATAR,
      role: isZh ? "待首轮实质话题自动定型" : "Evolving from first topic",
      bio: "",
      systemPrompt: isZh
        ? "你是用户的随身协作搭档，沟通自然简洁、逻辑清晰，善于结合上下文与 SOP 记忆持续推进事情。"
        : "You are the user's dedicated collaborator. Communicate naturally, concisely, and clearly in English (matching the user's language), leveraging context and SOP memory to keep things moving.",
      accentColor,
      profileInitialized: false,
      inContacts: false,
    });

    const now = new Date().toISOString();
    const segId = "seg_001";
    const substantive = isSubstantiveTopic(firstUserText);
    const topicPreview = substantive
      ? buildTopicSummary(firstUserText, isZh ? 30 : 40)
      : isZh
        ? "待开启实质话题"
        : "Awaiting first topic";

    const room: VirtualRoom = {
      id: makeId("room"),
      kind: "direct",
      primaryPersonaId: persona.id,
      userInitiatedDirect: true,
      pinned: false,
      archived: false,
      preventSleep: false,
      ...(options?.authState ? { authState: structuredClone(options.authState) } : {}),
      latestTopicSummary: topicPreview,
      name: persona.name,
      description: persona.role,
      icon: persona.avatar,
      personas: [{ ...persona }],
      activePersonaId: persona.id,
      activeSegmentId: segId,
      segments: [
        {
          segmentId: segId,
          index: 1,
          messageCount: 0,
          estimatedTokens: 0,
          startedAt: now,
          topicSummary: substantive ? buildTopicSummary(firstUserText, 26) : undefined,
        },
      ],
      runState: {
        activeSopName: "general-semantic-flow.sop",
        goal: substantive
          ? firstUserText.trim().slice(0, 80)
          : isZh
            ? "等待明确本轮协作主题"
            : "Awaiting collaboration topic",
        status: "running",
        currentStep: substantive
          ? isZh
            ? "首轮对话推进"
            : "Initial conversation"
          : isZh
            ? "等待破冰"
            : "Awaiting topic",
        steps: [],
        lastDecision: "",
        updatedAt: now,
      },
      assets: [],
      createdAt: now,
      updatedAt: now,
    };

    this.storage.saveRoom(room);
    return { room, persona };
  }

  /**
   * Finds or creates the canonical 1-on-1 direct room for a persona.
   * When `parentGroupId` is supplied:
   * - Default (`repackIfUnsetOnly = false`): packs that direct room into the group cleanly.
   * - When `repackIfUnsetOnly = true` (used on read-only hydration): creates missing direct room,
   *   and only assigns `parentGroupId` if unset or pointing to a non-existent group — never steals
   *   from another active group or unarchives on a read.
   */
  private isSupervisorDirectRoom(room: VirtualRoom | null | undefined): boolean {
    if (!room || room.kind !== "direct") return false;
    const o = room.authState?.capabilities?.orchestrate;
    return o === "allow" || o === "ask";
  }

  ensureDirectRoomForPersona(
    personaId: string,
    parentGroupId?: string,
    options?: { repackIfUnsetOnly?: boolean; skipRepack?: boolean; preferredLlm?: VirtualRoom["preferredLlm"] },
  ): VirtualRoom {
    const persona = this.getPersona(personaId);
    if (!persona) throw new Error(`Persona not found: ${personaId}`);

    const allRooms = this.storage.listRooms();
    const existing = allRooms.find(
      (r) =>
        r.kind === "direct" &&
        r.subRoomOrigin !== "workflow" &&
        (r.primaryPersonaId === personaId || r.personas[0]?.id === personaId),
    );

    const now = new Date().toISOString();
    if (existing) {
      if (this.isSupervisorDirectRoom(existing)) {
        // Supervisor workspaces must stay top-level and NEVER be packed/hidden under a group.
        if (existing.parentGroupId || existing.archived) {
          existing.parentGroupId = undefined;
          if (existing.archived) {
            existing.archived = false;
            existing.archivedAt = undefined;
            existing.updatedAt = now;
          }
          this.storage.saveRoom(existing);
        }
        return existing;
      }
      if (parentGroupId && !options?.skipRepack) {
        const currentParentValid = Boolean(
          existing.parentGroupId &&
            allRooms.some(
              (r) =>
                !r.archived &&
                !r.deletedAt &&
                r.id === existing.parentGroupId &&
                (existing.subRoomOrigin === "workflow" || r.kind === "group"),
            ),
        );
        const shouldRepack = options?.repackIfUnsetOnly
          ? !currentParentValid && !existing.archived && !existing.userInitiatedDirect
          : existing.parentGroupId !== parentGroupId || Boolean(existing.archived);

        if (shouldRepack) {
          const wasArchived = Boolean(existing.archived);
          existing.parentGroupId = parentGroupId;
          if (!options?.repackIfUnsetOnly) {
            existing.archived = false;
            existing.archivedAt = undefined;
          }
          // Preserve original updatedAt so dissolving/unpacking restores exact chat-list position
          if (wasArchived && !existing.archived) {
            existing.updatedAt = now;
          }
          this.storage.saveRoom(existing);
        }
      }
      return existing;
    }

    const segId = "seg_001";
    const directRoom: VirtualRoom = {
      id: makeId("room"),
      kind: "direct",
      primaryPersonaId: persona.id,
      ...(options?.preferredLlm ? { preferredLlm: { ...options.preferredLlm } } : {}),
      parentGroupId,
      pinned: false,
      archived: false,
      preventSleep: false,
      latestTopicSummary: persona.role,
      name: persona.name,
      description: persona.bio || persona.role,
      icon: persona.avatar,
      personas: [{ ...persona }],
      activePersonaId: persona.id,
      activeSegmentId: segId,
      segments: [
        {
          segmentId: segId,
          index: 1,
          messageCount: 0,
          estimatedTokens: 0,
          startedAt: now,
        },
      ],
      runState: {
        activeSopName: "general-semantic-flow.sop",
        goal: `与「${persona.name}」持续协作`,
        status: "running",
        currentStep: "就绪",
        steps: [],
        lastDecision: "",
        updatedAt: now,
      },
      assets: [],
      createdAt: now,
      updatedAt: now,
    };
    this.storage.saveRoom(directRoom);
    return directRoom;
  }

  /**
   * Creates an isolated workflow stage sub-room bound under a project parent room
   * (supports both `kind: "direct"` project bot rooms and `kind: "group"` project rooms).
   * Always sets `inContacts: false`, `userInitiatedDirect: false`, `subRoomOrigin: "workflow"`,
   * and `WORKFLOW_STAGE_MARKER` so it never leaks into the main sidebar or collides with squad-runner.
   */
  createWorkflowStageSubRoom(input: {
    projectRoomId: string;
    runId: string;
    stage: WorkflowStageId;
    attempt: number;
    title: string;
    role: string;
    systemPrompt: string;
    avatar?: string;
    authState: RoomAuthState;
    worktreePath?: string;
    worktreeBranch?: string;
    assignedModel?: { mode: string; model: string; effort?: ThinkingEffort };
  }): VirtualRoom {
    const now = new Date().toISOString();
    const personaId = makeId("persona_wf");
    const markerPrompt = input.systemPrompt.includes(WORKFLOW_STAGE_MARKER)
      ? input.systemPrompt
      : `${WORKFLOW_STAGE_MARKER}\n${input.systemPrompt}`;
    const persona: Persona = {
      id: personaId,
      name: input.title,
      role: input.role,
      bio: `工作流 ${input.runId} · ${input.stage} 阶段执行子房（第 ${input.attempt} 次尝试）`,
      avatar: input.avatar || createRandomPixelAvatar(personaId),
      accentColor: "#10b981",
      systemPrompt: markerPrompt,
      inContacts: false,
      profileInitialized: true,
    };

    const segId = "seg_001";
    const meta: WorkflowSubRoomMeta = {
      runId: input.runId,
      projectRoomId: input.projectRoomId,
      stage: input.stage,
      attempt: input.attempt,
      status: "active",
      worktreePath: input.worktreePath,
      worktreeBranch: input.worktreeBranch,
      assignedModel: input.assignedModel ? { ...input.assignedModel } : undefined,
    };

    const room: VirtualRoom = {
      id: makeId("room_wf"),
      kind: "direct",
      primaryPersonaId: persona.id,
      parentGroupId: input.projectRoomId,
      subRoomOrigin: "workflow",
      workflowMeta: meta,
      userInitiatedDirect: false,
      pinned: false,
      archived: false,
      preventSleep: false,
      latestTopicSummary: input.role,
      name: input.title,
      description: persona.bio || input.role,
      icon: persona.avatar,
      personas: [persona],
      activePersonaId: persona.id,
      activeSegmentId: segId,
      segments: [
        {
          segmentId: segId,
          index: 1,
          messageCount: 0,
          estimatedTokens: 0,
          startedAt: now,
        },
      ],
      preferredLlm: input.assignedModel
        ? {
            mode: input.assignedModel.mode,
            model: input.assignedModel.model,
            effort: input.assignedModel.effort,
          }
        : undefined,
      authState: {
        ...input.authState,
        updatedAt: input.authState.updatedAt || now,
      },
      runState: {
        activeSopName: "workflow-stage.sop",
        goal: input.title,
        status: "running",
        currentStep: "就绪",
        steps: [],
        lastDecision: "",
        updatedAt: now,
      },
      assets: [],
      createdAt: now,
      updatedAt: now,
    };
    this.storage.saveRoom(room);
    return room;
  }

  /** Updates metadata/preferredLlm/authState on an existing workflow stage sub-room safely. */
  updateWorkflowSubRoom(
    roomId: string,
    patch: {
      workflowMeta?: Partial<WorkflowSubRoomMeta>;
      preferredLlm?: { mode: string; model: string; effort?: ThinkingEffort } | null;
      authState?: RoomAuthState;
      archived?: boolean;
    },
  ): VirtualRoom | null {
    const room = this.storage.loadRoom(roomId);
    if (!room || room.subRoomOrigin !== "workflow") return null;
    const now = new Date().toISOString();
    if (patch.workflowMeta && room.workflowMeta) {
      room.workflowMeta = { ...room.workflowMeta, ...patch.workflowMeta };
    }
    if (patch.preferredLlm !== undefined) {
      room.preferredLlm = patch.preferredLlm
        ? {
            mode: patch.preferredLlm.mode,
            model: patch.preferredLlm.model,
            effort: patch.preferredLlm.effort,
          }
        : undefined;
    }
    if (patch.authState) {
      room.authState = { ...patch.authState, updatedAt: now };
    }
    if (typeof patch.archived === "boolean") {
      room.archived = patch.archived;
      room.archivedAt = patch.archived ? now : undefined;
      if (patch.archived) {
        room.pinned = false;
        room.pinnedAt = undefined;
      }
    }
    room.userInitiatedDirect = false;
    room.updatedAt = now;
    this.storage.saveRoom(room);
    if (room.archived) {
      this.purgeScheduledTasksForRoom(room.id);
    }
    return room;
  }

  /** Archives all workflow stage sub-rooms belonging to a specific workflow runId. */
  archiveWorkflowSubRoomsForRun(runId: string): VirtualRoom[] {
    const now = new Date().toISOString();
    const allRooms = this.storage.listRooms();
    const updated: VirtualRoom[] = [];
    for (const r of allRooms) {
      if (r.subRoomOrigin !== "workflow" || r.workflowMeta?.runId !== runId) continue;
      r.archived = true;
      r.archivedAt = now;
      r.pinned = false;
      r.pinnedAt = undefined;
      r.userInitiatedDirect = false;
      if (r.workflowMeta) {
        r.workflowMeta = { ...r.workflowMeta, status: "archived" };
      }
      r.updatedAt = now;
      this.storage.saveRoom(r);
      this.purgeScheduledTasksForRoom(r.id);
      updated.push(r);
    }
    return updated;
  }

  /** Lists all workflow stage sub-rooms belonging to a specific workflow runId. */
  listWorkflowSubRoomsForRun(runId: string): VirtualRoom[] {
    return this.storage
      .listRooms()
      .filter((r) => r.subRoomOrigin === "workflow" && r.workflowMeta?.runId === runId);
  }

  /**
   * Returns direct room ids for each member of a Semantic Packing Group (ensuring each exists
   * without stealing members from another active group or unarchiving rooms on read).
   */
  getGroupMemberDirectRooms(groupId: string): Record<string, VirtualRoom> {
    const group = this.requireRoom(groupId);
    const map: Record<string, VirtualRoom> = {};
    for (const p of group.personas) {
      map[p.id] = this.ensureDirectRoomForPersona(p.id, group.archived ? undefined : group.id, {
        repackIfUnsetOnly: true,
        skipRepack: Boolean(group.archived),
      });
    }
    return map;
  }

  /**
   * Semantic Packing Group: packs 1+ personas' direct chats under a folder-style group
   * (zero broadcast in daily 1-on-1 usage; optional parallel Group Review on demand).
   */
  createGroupFromPersonas(input: {
    name?: string;
    icon?: string;
    personaIds: string[];
    goal?: string;
    leadPersonaId?: string;
    authState?: RoomAuthState;
    preferredLlm?: VirtualRoom["preferredLlm"];
  }): VirtualRoom {
    const uniqueIds = Array.from(new Set(input.personaIds.filter(Boolean)));
    const allPersonas = this.storage.loadPersonas();
    const members = uniqueIds
      .map((id) => allPersonas.find((p) => p.id === id))
      .filter((p): p is Persona => Boolean(p))
      .map((p) => ({ ...p }));

    if (members.length === 0) {
      throw new Error("至少需要选择一位角色来创建群聊");
    }

    const explicitLead =
      input.leadPersonaId && members.some((m) => m.id === input.leadPersonaId)
        ? input.leadPersonaId
        : undefined;

    const defaultName =
      members.length <= 3
        ? members.map((m) => m.name).join(" · ")
        : `${members
            .slice(0, 2)
            .map((m) => m.name)
            .join(" · ")} 等${members.length}人`;

    const now = new Date().toISOString();
    const segId = "seg_001";
    const room: VirtualRoom = {
      id: makeId("room"),
      kind: "group",
      ...(explicitLead ? { primaryPersonaId: explicitLead } : {}),
      ...(input.preferredLlm ? { preferredLlm: { ...input.preferredLlm } } : {}),
      pinned: false,
      archived: false,
      preventSleep: false,
      ...(input.authState ? { authState: structuredClone(input.authState) } : {}),
      latestTopicSummary: members.map((m) => m.name).join("、"),
      sharedBrief: input.goal?.trim() || "",
      name: input.name?.trim() || defaultName,
      description: `${members.length} 位成员协作群`,
      icon: input.icon?.trim() || "👥",
      personas: members,
      activePersonaId: explicitLead || members[0].id,
      activeSegmentId: segId,
      segments: [
        {
          segmentId: segId,
          index: 1,
          messageCount: 0,
          estimatedTokens: 0,
          startedAt: now,
        },
      ],
      runState: {
        activeSopName: "group-collaboration.sop",
        goal: input.goal?.trim() || `由 ${members.map((m) => m.name).join("、")} 共同协作推进`,
        status: "running",
        currentStep: "语义打包群已就绪",
        steps: [],
        lastDecision: "",
        updatedAt: now,
      },
      assets: [],
      createdAt: now,
      updatedAt: now,
    };

    this.storage.saveRoom(room);

    // Pack each member's direct room into this group (preserving full chat history losslessly)
    for (const m of members) {
      this.ensureDirectRoomForPersona(m.id, room.id);
    }

    return room;
  }

  /**
   * Drag-and-drop or explicit add:
   * - Dropping persona onto an existing `group` packs their direct room into that group.
   * - Dropping persona onto a `direct` chat creates a new Semantic Packing Group combining both personas!
   */
  addOrMergePersonaIntoRoom(
    targetRoomId: string,
    personaId: string,
  ): { room: VirtualRoom; createdNewGroup: boolean; alreadyMember: boolean; addedPersona: Persona } {
    const targetRoom = this.requireRoom(targetRoomId);
    const persona = this.getPersona(personaId);
    if (!persona) throw new Error(`Persona not found: ${personaId}`);

    if (targetRoom.kind === "direct") {
      if (targetRoom.personas.some((p) => p.id === persona.id)) {
        return { room: targetRoom, createdNewGroup: false, alreadyMember: true, addedPersona: persona };
      }
      const existingIds = targetRoom.personas.map((p) => p.id);
      const group = this.createGroupFromPersonas({
        personaIds: [...existingIds, persona.id],
        ...(targetRoom.authState ? { authState: targetRoom.authState } : {}),
      });
      return { room: group, createdNewGroup: true, alreadyMember: false, addedPersona: persona };
    }

    // Target is already a group
    if (targetRoom.personas.some((p) => p.id === persona.id)) {
      const existingDirect = this.storage
        .listRooms()
        .find(
          (r) =>
            r.kind === "direct" &&
            (r.primaryPersonaId === persona.id || r.personas[0]?.id === persona.id),
        );
      const alreadyPackedHere = existingDirect?.parentGroupId === targetRoom.id;
      this.ensureDirectRoomForPersona(persona.id, targetRoom.id);
      return {
        room: targetRoom,
        createdNewGroup: false,
        alreadyMember: alreadyPackedHere,
        addedPersona: persona,
      };
    }

    const now = new Date().toISOString();
    targetRoom.personas.push({ ...persona });
    targetRoom.description = `${targetRoom.personas.length} 位成员协作群`;
    targetRoom.updatedAt = now;
    this.storage.saveRoom(targetRoom);

    // Pack this member's direct room into the group seamlessly
    this.ensureDirectRoomForPersona(persona.id, targetRoom.id);

    return { room: targetRoom, createdNewGroup: false, alreadyMember: false, addedPersona: persona };
  }

  /**
   * Releases a member's direct room from `groupId` without clobbering its original `updatedAt`,
   * so the member returns to their exact prior position in the outer chat list.
   */
  private releaseDirectRoomFromGroup(
    directRoom: VirtualRoom,
    groupId: string,
    allRooms: VirtualRoom[],
    now: string,
  ): void {
    const pid = directRoom.primaryPersonaId || directRoom.personas[0]?.id;
    const otherGroup = pid
      ? allRooms.find(
          (g) =>
            g.kind === "group" &&
            g.id !== groupId &&
            !g.archived &&
            g.personas.some((p) => p.id === pid),
        )
      : undefined;
    directRoom.parentGroupId = this.isSupervisorDirectRoom(directRoom)
      ? undefined
      : otherGroup
        ? otherGroup.id
        : undefined;
    if (!otherGroup && !directRoom.userInitiatedDirect) {
      const persona = pid
        ? this.getPersona(pid) || directRoom.personas.find((p) => p.id === pid)
        : undefined;
      const isUnregisteredTemp =
        isWorkflowSubRoom(directRoom) ||
        persona?.inContacts === false ||
        Boolean(persona?.id.startsWith("persona_host_")) ||
        Boolean((persona?.systemPrompt || "").includes("<!-- tedcub:squad-delegate -->"));
      if (isUnregisteredTemp) {
        directRoom.archived = true;
        directRoom.archivedAt = now;
      }
    }
    this.storage.saveRoom(directRoom);
    if (directRoom.archived) {
      this.purgeScheduledTasksForRoom(directRoom.id);
    }
  }

  removePersonaFromGroup(roomId: string, personaId: string): VirtualRoom {
    const room = this.requireRoom(roomId);
    if (room.kind !== "group") {
      throw new Error("仅群聊支持移出成员");
    }
    const target = room.personas.find((p) => p.id === personaId);
    if (!target) {
      throw new Error(`该成员不在群聊中：${personaId}`);
    }
    if (room.personas.length <= 1) {
      throw new Error("群聊至少需要保留 1 位成员");
    }

    const now = new Date().toISOString();
    room.personas = room.personas.filter((p) => p.id !== personaId);
    if (room.activePersonaId === personaId) {
      room.activePersonaId = room.personas[0].id;
    }
    room.description = `${room.personas.length} 位成员协作群`;
    room.updatedAt = now;
    this.storage.saveRoom(room);

    // Purge any scheduled tasks inside this group that were bound specifically to the removed persona
    let removedGroupTasks = 0;
    for (const task of this.storage.listScheduledTasks({ roomId })) {
      if (task.personaId === personaId && this.storage.deleteScheduledTask(task.id)) {
        removedGroupTasks += 1;
      }
    }
    if (removedGroupTasks > 0) {
      this.emitScheduleChanged();
    }

    // Losslessly release member's direct chat back to outer sidebar (or another group they still belong to)
    const allRooms = this.storage.listRooms();
    const directRoom = allRooms.find(
      (r) =>
        r.kind === "direct" &&
        r.subRoomOrigin !== "workflow" &&
        (r.primaryPersonaId === personaId || r.personas[0]?.id === personaId),
    );
    if (directRoom && directRoom.parentGroupId === roomId) {
      this.releaseDirectRoomFromGroup(directRoom, roomId, allRooms, now);
    }

    return room;
  }

  /**
   * Dissolves a group chat: releases all packed member direct chats back to the outer list
   * without losing a single message or changing their original sort position, then removes the group container.
   */
  dissolveGroup(groupId: string): {
    dissolvedGroupId: string;
    releasedRoomIds: string[];
    rooms: VirtualRoom[];
  } {
    const group = this.requireRoom(groupId);
    if (group.kind !== "group") {
      throw new Error("仅群聊支持解散操作");
    }
    const now = new Date().toISOString();
    const allRooms = this.storage.listRooms();
    const releasedRoomIds: string[] = [];

    for (const r of allRooms) {
      if (r.kind === "direct" && r.parentGroupId === groupId) {
        this.releaseDirectRoomFromGroup(r, groupId, allRooms, now);
        if (!r.archived) {
          releasedRoomIds.push(r.id);
        }
      }
    }

    this.storage.deleteRoom(groupId);
    this.purgeScheduledTasksForRoom(groupId);
    return {
      dissolvedGroupId: groupId,
      releasedRoomIds,
      rooms: this.storage.listRooms(),
    };
  }

  /**
   * Permanently deletes a room (direct or group).
   * - If deleting a group: releases any packed direct rooms so no chat becomes an invisible orphan.
   * - If deleting a direct room: cleans up non-default persona if no longer referenced anywhere.
   */
  deleteRoom(roomId: string): {
    deleted: boolean;
    rooms: VirtualRoom[];
    personas: Persona[];
  } {
    const room = this.storage.loadRoom(roomId);
    if (!room) {
      return { deleted: false, rooms: this.storage.listRooms(), personas: this.storage.loadPersonas() };
    }

    const now = new Date().toISOString();
    if (room.kind === "group") {
      // Unlink packed direct rooms safely (re-anchor to another active group if shared, else return to outer list)
      const allRooms = this.storage.listRooms();
      for (const r of allRooms) {
        if (r.kind === "direct" && r.parentGroupId === roomId) {
          this.releaseDirectRoomFromGroup(r, roomId, allRooms, now);
        }
      }
    }

    const deleted = this.storage.deleteRoom(roomId);
    if (deleted) {
      this.storage.deleteInflightTurn(roomId);
      this.purgeScheduledTasksForRoom(roomId);
    }

    // Clean up orphaned persona if deleting a direct room
    if (deleted && room.kind === "direct" && room.primaryPersonaId) {
      const pid = room.primaryPersonaId;
      const remainingRooms = this.storage.listRooms();
      const stillUsed = remainingRooms.some(
        (r) => r.primaryPersonaId === pid || r.personas.some((p) => p.id === pid),
      );
      if (!stillUsed) {
        const nextPersonas = this.storage.loadPersonas().filter((p) => p.id !== pid);
        this.storage.savePersonas(nextPersonas);
      }
    }

    return {
      deleted,
      rooms: this.storage.listRooms(),
      personas: this.storage.loadPersonas(),
    };
  }

  /**
   * WeChat Layer-1 "Delete Chat" (删除聊天):
   * - Direct chat: removes the room from the Chats list and resets the visible screen & LLM context
   *   to 0 (via a `clearedTs` watermark + fresh empty segment), while KEEPING the persona in Contacts
   *   AND retaining 100% of underlying messages in `chat.db` for global search & Trash restore.
   * - Group chat: soft-deletes the group safely into Trash while releasing packed direct chats.
   */
  clearRoomChat(roomId: string): {
    cleared: boolean;
    room: VirtualRoom | null;
    rooms: VirtualRoom[];
    personas: Persona[];
  } {
    const room = this.storage.loadRoom(roomId);
    if (!room) {
      return {
        cleared: false,
        room: null,
        rooms: this.storage.listRooms(),
        personas: this.storage.loadPersonas(),
      };
    }

    if (room.kind === "group") {
      const res = this.deleteRoom(roomId);
      return {
        cleared: res.deleted,
        room: null,
        rooms: res.rooms,
        personas: res.personas,
      };
    }

    this.storage.deleteInflightTurn(roomId);

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const currentSeg = this.requireActiveSegment(room);
    if (!currentSeg.closedAt) {
      currentSeg.closedAt = now;
      currentSeg.rolloverReason = "chat_cleared";
    }
    const nextIdx = (room.segments[room.segments.length - 1]?.index || room.segments.length) + 1;
    const nextSegId = `seg_${String(nextIdx).padStart(3, "0")}`;
    room.segments.push({
      segmentId: nextSegId,
      index: nextIdx,
      messageCount: 0,
      estimatedTokens: 0,
      startedAt: now,
    });
    room.activeSegmentId = nextSegId;
    room.clearedAt = now;
    room.clearedTs = nowMs;
    room.archived = true;
    room.archivedAt = now;
    room.userInitiatedDirect = false;
    room.pinned = false;
    room.pinnedAt = undefined;
    room.lastMessagePreview = undefined;
    room.latestTopicSummary = room.personas[0]?.role || "";
    room.runState = {
      ...room.runState,
      lastDecision: "",
      currentStep: "Ready",
      updatedAt: now,
    };
    room.updatedAt = now;
    this.storage.saveRoom(room);
    this.purgeScheduledTasksForRoom(roomId);

    return {
      cleared: true,
      room,
      rooms: this.storage.listRooms(),
      personas: this.storage.loadPersonas(),
    };
  }

  /**
   * WeChat Layer-2 Contacts "Unfollow" (取消关注):
   * Releases the persona from both Contacts and Chats into the underlying Trash while keeping
   * the character profile AND every historical message recoverable inside `chat.db`.
   */
  unfollowPersona(personaId: string): {
    unfollowed: boolean;
    rooms: VirtualRoom[];
    personas: Persona[];
  } {
    const persona = this.getPersona(personaId);
    if (!persona) {
      return {
        unfollowed: false,
        rooms: this.storage.listRooms(),
        personas: this.storage.loadPersonas(),
      };
    }

    // Ensure a 1-on-1 room record exists so the character + history always appear in Settings -> Trash
    const directRoom = this.ensureDirectRoomForPersona(personaId, undefined, { skipRepack: true });
    const now = new Date().toISOString();

    // Remove from any active group chat without destroying group conversations
    const allRooms = this.storage.listRooms();
    for (const r of allRooms) {
      if (r.kind === "group" && r.personas.some((p) => p.id === personaId)) {
        const nextMembers = r.personas.filter((p) => p.id !== personaId);
        if (nextMembers.length === 0) {
          this.storage.deleteRoom(r.id);
          this.purgeScheduledTasksForRoom(r.id);
        } else {
          r.personas = nextMembers;
          if (r.activePersonaId === personaId) {
            r.activePersonaId = nextMembers[0].id;
          }
          r.description = `${nextMembers.length} 位成员协作群`;
          r.updatedAt = now;
          this.storage.saveRoom(r);
        }
      }
    }

    this.storage.deleteRoom(directRoom.id);
    this.storage.softDeletePersona(personaId);
    this.purgeScheduledTasksForRoom(directRoom.id);
    this.purgeScheduledTasksForPersona(personaId);

    return {
      unfollowed: true,
      rooms: this.storage.listRooms(),
      personas: this.storage.loadPersonas(),
    };
  }

  listDeletedRooms(): TrashCharacterItem[] {
    return this.storage.listDeletedRooms();
  }

  listRecoverableTrashPaged(options?: { beforeTs?: number; limit?: number }): PagedTrashResult {
    return this.storage.listRecoverableTrashPaged(options);
  }

  restoreRoom(roomId: string): {
    room: VirtualRoom | null;
    rooms: VirtualRoom[];
    personas: Persona[];
  } {
    const room = this.storage.restoreRoom(roomId);
    return {
      room,
      rooms: this.storage.listRooms(),
      personas: this.storage.loadPersonas(),
    };
  }

  purgeRoom(roomId: string): {
    purged: boolean;
    deletedRooms: TrashCharacterItem[];
  } {
    const purged = this.storage.purgeRoom(roomId);
    return {
      purged,
      deletedRooms: this.storage.listDeletedRooms(),
    };
  }

  getArchiveStats(): ChatArchiveStats {
    return this.storage.getArchiveStats();
  }

  queryChatDataset(options: DatasetQueryOptions = {}): ChatDatasetRecord[] {
    return this.storage.queryMessagesDataset(options);
  }

  queryChatDatasetPaged(options: DatasetQueryOptions = {}): PagedDatasetResult {
    return this.storage.queryMessagesDatasetPaged(options);
  }

  exportChatArchive() {
    return this.storage.exportArchiveSnapshot();
  }

  saveUpload(input: {
    name: string;
    mimeType: string;
    buffer: Buffer;
    kind: "image" | "file";
    textExcerpt?: string;
  }): ChatAttachment {
    return this.storage.saveUpload(input);
  }

  resolveUploadPath(storageName: string): string | null {
    return this.storage.resolveUploadPath(storageName);
  }

  /**
   * Generate a clean plain-text conversation summary ("接力棒") that users can copy
   * or carry directly into a brand new chat to branch cleanly without dragging stale noise.
   */
  generateSummaryBaton(roomId: string): ConversationSummaryBaton {
    const room = this.requireRoom(roomId);
    const recent = this.storage
      .loadRoomMessages(roomId, 30, room.clearedTs ?? null)
      .filter((m) => m.role !== "system");

    const startAt = recent[0]?.createdAt ?? null;
    const endAt = recent[recent.length - 1]?.createdAt ?? null;

    const userTurns = recent.filter((m) => m.role === "user");
    const assistantTurns = recent.filter((m) => m.role === "assistant");

    const formatClock = (iso: string | null) => {
      if (!iso) return "-";
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts)) return iso.replace("T", " ").slice(0, 16);
      const d = new Date(ts);
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      const hh = String(d.getHours()).padStart(2, "0");
      const mi = String(d.getMinutes()).padStart(2, "0");
      return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
    };

    const lines: string[] = [
      `【对话摘要 · 接力棒】`,
      `来源会话：${room.name}${room.kind === "group" ? `（${room.personas.length}人群）` : ""}`,
      `时间跨度：${formatClock(startAt)} ~ ${formatClock(endAt)}（共 ${recent.length} 条消息）`,
    ];

    const goal = room.runState.goal?.trim();
    if (goal && !PLACEHOLDER_GOALS.has(goal)) {
      lines.push(`当前主题：${goal}`);
    }
    if (room.runState.lastDecision?.trim()) {
      lines.push(`已确认决策：${room.runState.lastDecision.trim()}`);
    }
    if (room.sharedBrief?.trim()) {
      lines.push(`共享约束：${room.sharedBrief.trim()}`);
    }

    if (userTurns.length > 0) {
      lines.push("", "关键诉求与进展：");
      for (const u of userTurns.slice(-5)) {
        const clean = u.content.replace(/\s+/g, " ").trim().slice(0, 110);
        lines.push(`- [${formatClock(u.createdAt)}] ${clean}${u.content.length > 110 ? "…" : ""}`);
      }
    }

    if (assistantTurns.length > 0) {
      const latestReply = assistantTurns[assistantTurns.length - 1];
      const snippet = latestReply.content
        .replace(/```[\s\S]*?```/g, "[代码块]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 220);
      lines.push("", "最新回复要点：");
      lines.push(
        `${latestReply.personaName || room.name}：${snippet}${latestReply.content.length > 220 ? "…" : ""}`,
      );
    }

    lines.push("", "请基于以上接力棒上下文继续推进下一步：");

    return {
      roomId: room.id,
      roomName: room.name,
      generatedAt: new Date().toISOString(),
      messageCount: recent.length,
      timeRange: { startAt, endAt },
      plainText: lines.join("\n"),
    };
  }

  /**
   * Resolves the designated Lead / Orchestrator persona for a group room, if one exists.
   * Prevents auto-conjuring a redundant "群主持人" when a group already has an explicit Lead
   * (`primaryPersonaId`, `squadState.leadPersonaId`, or a real non-delegate Lead alongside
   * squad-delegate members). Returns `null` for leaderless ad-hoc peer groups.
   */
  resolveGroupLeadPersona(room: VirtualRoom): Persona | null {
    if (room.kind !== "group" || room.personas.length === 0) return null;
    const isDelegate = (p: Persona) =>
      Boolean((p.systemPrompt || "").includes("<!-- tedcub:squad-delegate -->"));
    const isAutoHost = (p: Persona) => p.id.startsWith("persona_host_");

    if (room.primaryPersonaId) {
      const explicit = room.personas.find(
        (p) => p.id === room.primaryPersonaId && !isDelegate(p),
      );
      if (explicit) return explicit;
    }

    if (room.squadState?.leadPersonaId) {
      const squadLead = room.personas.find(
        (p) => p.id === room.squadState!.leadPersonaId && !isDelegate(p),
      );
      if (squadLead) return squadLead;
    }

    // Legacy squad groups created before `primaryPersonaId` was persisted:
    // if the group contains delegated specialists, the real non-host non-delegate member is the Lead.
    const hasDelegates = room.personas.some(isDelegate);
    if (hasDelegates) {
      const realLead = room.personas.find((p) => !isDelegate(p) && !isAutoHost(p));
      if (realLead) return realLead;
    }

    return null;
  }

  /**
   * Ensure a group has a default Host persona when the user talks in a group
   * without @-mentioning any specific member.
   */
  ensureGroupHostPersona(roomId: string): Persona {
    const room = this.requireRoom(roomId);
    const existingLead = this.resolveGroupLeadPersona(room);
    if (existingLead) return existingLead;
    const existingHost = room.personas.find(
      (p) => p.id.startsWith("persona_host_") || p.role.includes("主持"),
    );
    if (existingHost) return existingHost;

    const now = new Date().toISOString();
    const host: Persona = {
      id: makeId("persona_host"),
      name: "群主持人",
      avatar: "🎙️",
      role: "群聊主持与统筹",
      bio: "默认群主持，未指定对象时自动接话、串联讨论并在需要时建议拉成员分工",
      systemPrompt:
        "你是本群的默认主持人。当用户在群里直接说话而未 @ 指定成员时，由你自然接话、推进讨论、梳理共识；必要时可以简短建议 @ 哪位群成员补充专业意见，保持清晰克制。",
      accentColor: "#0F172A",
      profileInitialized: true,
      inContacts: false,
      createdAt: now,
      updatedAt: now,
    };

    const allPersonas = this.storage.loadPersonas();
    allPersonas.push(host);
    this.storage.savePersonas(allPersonas);

    room.personas.unshift(host);
    room.activePersonaId = host.id;
    room.description = `${room.personas.length} 位成员协作群`;
    room.updatedAt = now;
    this.storage.saveRoom(room);
    return host;
  }

  updateRoom(
    roomId: string,
    patch: {
      name?: string;
      icon?: string;
      description?: string;
      goal?: string;
      pinned?: boolean;
      archived?: boolean;
      preventSleep?: boolean;
      sharedBrief?: string;
      latestTopicSummary?: string;
      primaryPersonaId?: string;
      activePersonaId?: string;
      personas?: Persona[];
      squadState?: RoomSquadState | null;
      preferredLlm?: { mode: string; model: string; effort?: ThinkingEffort } | null;
      authState?: RoomAuthState | null;
      supervisorRoomId?: string | null;
      supervisorAssignedAt?: string | null;
      pendingDispatchReport?: PendingDispatchReport | null;
      pendingHandoffNotice?: PendingSupervisorHandoffNotice | null;
    },
  ): VirtualRoom {
    const room = this.requireRoom(roomId);
    const now = new Date().toISOString();

    if (patch.name !== undefined && patch.name.trim()) {
      const nextName = patch.name.trim();
      room.name = nextName;
      // Keep authoritative `personas` table in sync when renaming a 1-on-1 direct chat
      if ((room.kind || "direct") === "direct") {
        const primaryId = room.primaryPersonaId || room.personas[0]?.id;
        if (primaryId) {
          room.personas = room.personas.map((p) =>
            p.id === primaryId ? { ...p, name: nextName, profileInitialized: true, updatedAt: now } : p,
          );
          const allPersonas = this.storage.loadPersonas();
          const pIdx = allPersonas.findIndex((p) => p.id === primaryId);
          if (pIdx >= 0) {
            allPersonas[pIdx] = {
              ...allPersonas[pIdx],
              name: nextName,
              profileInitialized: true,
              updatedAt: now,
            };
            this.storage.savePersonas(allPersonas);
          }
        }
      }
    }
    if (patch.icon !== undefined && patch.icon.trim()) {
      room.icon = patch.icon.trim();
    }
    if (patch.description !== undefined) {
      room.description = patch.description.trim();
    }
    if (patch.goal !== undefined) {
      room.runState.goal = patch.goal.trim();
      room.runState.updatedAt = now;
    }
    if (patch.sharedBrief !== undefined) {
      room.sharedBrief = patch.sharedBrief.trim();
    }
    if (patch.latestTopicSummary !== undefined) {
      room.latestTopicSummary = patch.latestTopicSummary.trim();
    }
    if (
      patch.primaryPersonaId !== undefined &&
      room.personas.some((p) => p.id === patch.primaryPersonaId)
    ) {
      room.primaryPersonaId = patch.primaryPersonaId;
    }
    if (Array.isArray(patch.personas)) {
      room.personas = patch.personas.map((p) => ({ ...p }));
    }
    if (
      patch.activePersonaId !== undefined &&
      room.personas.some((p) => p.id === patch.activePersonaId)
    ) {
      room.activePersonaId = patch.activePersonaId;
    }
    if (patch.squadState !== undefined) {
      room.squadState = patch.squadState === null ? undefined : patch.squadState;
      if (
        patch.squadState?.leadPersonaId &&
        room.kind === "group" &&
        !room.primaryPersonaId &&
        room.personas.some((p) => p.id === patch.squadState!.leadPersonaId)
      ) {
        room.primaryPersonaId = patch.squadState.leadPersonaId;
      }
    }
    if (patch.preferredLlm !== undefined) {
      if (patch.preferredLlm === null) {
        room.preferredLlm = undefined;
      } else {
        const nextMode = patch.preferredLlm.mode?.trim();
        const nextModel = patch.preferredLlm.model?.trim();
        if (nextMode && nextModel) {
          room.preferredLlm = {
            mode: nextMode,
            model: nextModel,
            ...(patch.preferredLlm.effort ? { effort: patch.preferredLlm.effort } : {}),
          };
        }
      }
    }
    if (typeof patch.pinned === "boolean") {
      room.pinned = patch.pinned;
      room.pinnedAt = patch.pinned ? now : undefined;
    }
    if (typeof patch.archived === "boolean") {
      room.archived = patch.archived;
      room.archivedAt = patch.archived ? now : undefined;
      if (patch.archived) {
        room.pinned = false;
        room.pinnedAt = undefined;
        this.purgeScheduledTasksForRoom(roomId);
      }
    }
    if (typeof patch.preventSleep === "boolean") {
      room.preventSleep = patch.preventSleep;
    }
    if (patch.authState !== undefined) {
      room.authState = patch.authState === null ? undefined : structuredClone(patch.authState);
    }
    if (patch.supervisorRoomId !== undefined) {
      room.supervisorRoomId =
        patch.supervisorRoomId === null ? undefined : patch.supervisorRoomId.trim() || undefined;
    }
    if (patch.supervisorAssignedAt !== undefined) {
      room.supervisorAssignedAt =
        patch.supervisorAssignedAt === null
          ? undefined
          : patch.supervisorAssignedAt.trim() || undefined;
    }
    if (patch.pendingDispatchReport !== undefined) {
      room.pendingDispatchReport =
        patch.pendingDispatchReport === null
          ? undefined
          : structuredClone(patch.pendingDispatchReport);
    }
    if (patch.pendingHandoffNotice !== undefined) {
      room.pendingHandoffNotice =
        patch.pendingHandoffNotice === null
          ? undefined
          : structuredClone(patch.pendingHandoffNotice);
    }
    room.updatedAt = now;
    this.storage.saveRoom(room);

    // Keep 1-on-1 direct room synced with its primary persona when name/icon/description changed
    if (
      room.kind === "direct" &&
      room.primaryPersonaId &&
      (patch.name !== undefined || patch.icon !== undefined || patch.description !== undefined)
    ) {
      const existing = this.getPersona(room.primaryPersonaId);
      if (existing) {
        this.updatePersona(room.primaryPersonaId, {
          name: patch.name !== undefined ? room.name : undefined,
          avatar: patch.icon !== undefined ? room.icon : undefined,
          bio: patch.description !== undefined ? room.description : undefined,
        });
      }
    }

    return this.requireRoom(roomId);
  }

  /** Backward-compatible room creation (used by existing tests & scripts). */
  createRoom(input: {
    name: string;
    description?: string;
    icon?: string;
    goal?: string;
    activeSopName?: string;
    kind?: "direct" | "group";
    personas?: Persona[];
    authState?: RoomAuthState;
    preferredLlm?: VirtualRoom["preferredLlm"];
  }): VirtualRoom {
    const now = new Date().toISOString();
    const segId = "seg_001";
    let personas: Persona[] =
      input.personas && input.personas.length > 0
        ? input.personas.map((p) => ({ ...p }))
        : this.storage.loadPersonas().map((p) => ({ ...p }));
    if (personas.length === 0) {
      const fresh = this.createPersona({
        name: "新搭档",
        avatar: UNKNOWN_PERSONA_AVATAR,
        role: "待首轮实质话题自动定型",
        bio: "",
        systemPrompt:
          "你是用户的随身协作搭档，沟通自然简洁、逻辑清晰，善于结合上下文与 SOP 记忆持续推进事情。",
        profileInitialized: false,
      });
      personas = [{ ...fresh }];
    }
    const room: VirtualRoom = {
      id: makeId("room"),
      kind: input.kind || "group",
      ...(input.preferredLlm ? { preferredLlm: { ...input.preferredLlm } } : {}),
      pinned: false,
      preventSleep: false,
      ...(input.authState ? { authState: structuredClone(input.authState) } : {}),
      name: input.name.trim() || "新建群聊",
      description: input.description?.trim() || "无物理文件夹绑定的语义协作群",
      icon: input.icon?.trim() || "💬",
      personas,
      activePersonaId: personas[0].id,
      activeSegmentId: segId,
      segments: [
        {
          segmentId: segId,
          index: 1,
          messageCount: 0,
          estimatedTokens: 0,
          startedAt: now,
        },
      ],
      runState: {
        activeSopName: input.activeSopName || "general-semantic-flow.sop",
        goal: input.goal || `推进「${input.name}」的讨论与落地`,
        status: "running",
        currentStep: "意图对齐与协作推进",
        steps: [
          { id: "step_1", title: "意图对齐与语义路由", status: "in_progress" },
          { id: "step_2", title: "原型实验与工具执行", status: "pending" },
          { id: "step_3", title: "验收沉淀到 trails", status: "pending" },
        ],
        lastDecision: "初始化协作群，采用 SOP 外置状态 + 无感切段模式",
        updatedAt: now,
      },
      assets: [],
      createdAt: now,
      updatedAt: now,
    };
    this.storage.saveRoom(room);
    return room;
  }

  addPersona(
    roomId: string,
    input: { name: string; role: string; systemPrompt: string; avatar?: string; accentColor?: string; bio?: string },
  ): Persona {
    const room = this.requireRoom(roomId);
    const persona = this.createPersona(input);
    room.personas.push({ ...persona });
    if (room.personas.length > 1) {
      room.kind = "group";
    }
    room.activePersonaId = persona.id;
    room.updatedAt = new Date().toISOString();
    this.storage.saveRoom(room);

    // Ensure the new member also has a packed 1-on-1 direct room when joining a group
    if (room.kind === "group") {
      this.ensureDirectRoomForPersona(persona.id, room.id);
    }

    return persona;
  }

  setActivePersona(roomId: string, personaId: string): VirtualRoom {
    const room = this.requireRoom(roomId);
    const found = room.personas.find((p) => p.id === personaId);
    if (!found) throw new Error(`Persona not found: ${personaId}`);
    room.activePersonaId = found.id;
    room.updatedAt = new Date().toISOString();
    this.storage.saveRoom(room);
    return room;
  }

  updateRunState(roomId: string, patch: Partial<SopRunState>): VirtualRoom {
    const room = this.requireRoom(roomId);
    room.runState = {
      ...room.runState,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    room.updatedAt = room.runState.updatedAt;
    this.storage.saveRoom(room);
    return room;
  }

  registerAsset(
    roomId: string,
    input: { label: string; location: string; kind: LogicalAsset["kind"] },
  ): LogicalAsset {
    const room = this.requireRoom(roomId);
    const partner =
      room.personas.find((p) => p.id === room.activePersonaId)?.name ||
      room.personas[0]?.name ||
      room.name;
    const topic = room.latestTopicSummary || room.runState?.goal || undefined;
    if ((input.kind === "file" || input.kind === "folder") && path.isAbsolute(input.location)) {
      this.recordHotPath({
        filePath: input.location,
        partnerName: partner,
        topic,
        roomWorkspacePaths: room.authState?.allowedDirectories ?? [],
      });
    }
    const existingIdx = room.assets.findIndex((a) => a.location === input.location);
    if (existingIdx >= 0) {
      const [existing] = room.assets.splice(existingIdx, 1);
      existing.addedAt = new Date().toISOString();
      room.assets.push(existing);
      room.updatedAt = existing.addedAt;
      this.storage.saveRoom(room);
      return existing;
    }
    const asset: LogicalAsset = {
      id: makeId("asset"),
      label: input.label,
      location: input.location,
      kind: input.kind,
      addedAt: new Date().toISOString(),
    };
    if ((input.kind === "file" || input.kind === "folder") && isNoisyAssetPath(input.location)) {
      return asset;
    }
    room.assets.push(asset);
    while (room.assets.length > MAX_ROOM_ASSETS_LRU) {
      const evictIdx = room.assets.findIndex((a) => a.kind !== "folder");
      room.assets.splice(evictIdx >= 0 ? evictIdx : 0, 1);
    }
    room.updatedAt = asset.addedAt;
    this.storage.saveRoom(room);
    return asset;
  }

  /**
   * Prunes noisy/malformed asset paths and enforces the LRU cap across all rooms in SQLite.
   * Safe and idempotent: never touches messages, segments, or run state.
   */
  pruneRoomAssets(): { roomsCleaned: number; removedAssets: number } {
    let roomsCleaned = 0;
    let removedAssets = 0;
    for (const room of this.listRooms()) {
      const before = room.assets.length;
      if (before === 0) continue;
      const seen = new Set<string>();
      const cleaned: LogicalAsset[] = [];
      for (const a of room.assets) {
        if (!a?.location) continue;
        if ((a.kind === "file" || a.kind === "folder") && isNoisyAssetPath(a.location)) continue;
        if (seen.has(a.location)) continue;
        seen.add(a.location);
        cleaned.push(a);
      }
      while (cleaned.length > MAX_ROOM_ASSETS_LRU) {
        const evictIdx = cleaned.findIndex((a) => a.kind !== "folder");
        cleaned.splice(evictIdx >= 0 ? evictIdx : 0, 1);
      }
      if (cleaned.length !== before) {
        room.assets = cleaned;
        this.storage.saveRoom(room);
        roomsCleaned += 1;
        removedAssets += before - cleaned.length;
      }
    }
    return { roomsCleaned, removedAssets };
  }

  getSegmentMessages(roomId: string, segmentId?: string): PagedRoomMessagesResult {
    const room = this.requireRoom(roomId);
    const targetSegId = segmentId || room.activeSegmentId;
    const idx = room.segments.findIndex((s) => s.segmentId === targetSegId);
    if (idx < 0) {
      return {
        segmentId: targetSegId,
        previousSegmentId: null,
        nextSegmentId: null,
        messages: [],
        hasMoreOlder: false,
        nextBeforeTs: null,
        nextBeforeId: null,
        windowStartIso: null,
        windowEndIso: null,
      };
    }

    // When loading the latest active view without forcing an explicit historical segment,
    // use seamless 50-item keyset pagination (no 24h day cutoff) so multi-day rooms stay continuous.
    if (!segmentId) {
      return this.getRoomMessagesWindow(roomId, { limit: 50 });
    }

    const messages = this.storage.loadSegmentMessages(roomId, targetSegId, room.clearedTs);
    return {
      segmentId: targetSegId,
      previousSegmentId: idx > 0 ? room.segments[idx - 1].segmentId : null,
      nextSegmentId: idx < room.segments.length - 1 ? room.segments[idx + 1].segmentId : null,
      messages,
      hasMoreOlder: idx > 0,
      nextBeforeTs: messages[0] ? Date.parse(messages[0].createdAt) || null : null,
      nextBeforeId: messages[0]?.id || null,
      windowStartIso: messages[0]?.createdAt || null,
      windowEndIso: messages[messages.length - 1]?.createdAt || null,
    };
  }

  getRoomMessagesWindow(
    roomId: string,
    options: Omit<RoomMessagesWindowOptions, "minCreatedTsExclusive"> = {},
  ): PagedRoomMessagesResult {
    const room = this.requireRoom(roomId);
    const win = this.storage.queryRoomMessagesWindow(roomId, {
      ...options,
      minCreatedTsExclusive: room.clearedTs ?? null,
    });
    const activeIdx = room.segments.findIndex((s) => s.segmentId === room.activeSegmentId);
    return {
      segmentId: room.activeSegmentId,
      previousSegmentId:
        win.hasMoreOlder && activeIdx > 0 ? room.segments[activeIdx - 1].segmentId : null,
      nextSegmentId: null,
      messages: win.messages,
      hasMoreOlder: win.hasMoreOlder,
      nextBeforeTs: win.nextBeforeTs,
      nextBeforeId: win.nextBeforeId,
      windowStartIso: win.windowStartIso,
      windowEndIso: win.windowEndIso,
    };
  }

  listSegmentBookmarks(roomId: string): SegmentBookmark[] {
    const room = this.requireRoom(roomId);
    let dirty = false;
    const bookmarks: SegmentBookmark[] = room.segments.map((seg) => {
      let topicSummary = seg.topicSummary;
      let previewText = seg.previewText;
      if (!topicSummary) {
        const msgs = this.storage.loadSegmentMessages(roomId, seg.segmentId);
        const derived = summarizeSegmentTopic(msgs, room);
        topicSummary = derived.topicSummary;
        previewText = derived.previewText;
        // Persist lazy backfill for already-closed legacy segments
        if (seg.closedAt) {
          seg.topicSummary = topicSummary;
          seg.previewText = previewText;
          dirty = true;
        }
      }
      return {
        segmentId: seg.segmentId,
        index: seg.index,
        topicSummary,
        previewText,
        messageCount: seg.messageCount,
        estimatedTokens: seg.estimatedTokens,
        startedAt: seg.startedAt,
        closedAt: seg.closedAt,
        isActive: seg.segmentId === room.activeSegmentId,
      };
    });
    if (dirty) {
      this.storage.saveRoom(room);
    }
    return bookmarks.reverse();
  }

  searchChatHistory(roomId: string, query: string, limit = 50, now?: Date): ChatMessage[] {
    const room = this.requireRoom(roomId);
    return this.storage.searchRoomMessages(roomId, query, limit, room.clearedTs ?? null, now);
  }

  /**
   * Cross-room global chat history search aligned with Sidebar visibility rules:
   * excludes archived rooms, active-group hidden child sub-rooms, and uninitiated
   * background group-delegate direct rooms, while honoring each room's `clearedTs`.
   */
  searchGlobalChatHistory(
    query: string,
    options?: {
      roomId?: string;
      limitRooms?: number;
      maxHitsPerRoom?: number;
      now?: Date;
    },
  ): GlobalMessageSearchResult {
    const rooms = this.storage.listRooms();
    const activeGroups = rooms.filter((r) => r.kind === "group" && !r.archived);
    const activeGroupIds = new Set(activeGroups.map((r) => r.id));
    const activeGroupMemberIds = new Set<string>();
    for (const g of activeGroups) {
      for (const p of g.personas) {
        activeGroupMemberIds.add(p.id);
      }
    }
    const excludedRoomIds = new Set<string>();
    const clearedTsByRoom = new Map<string, number>();

    const { activeParentIds, activeGroupIds: unifiedActiveGroupIds } = collectActiveParentRoomIds(rooms);
    for (const r of rooms) {
      if (typeof r.clearedTs === "number" && Number.isFinite(r.clearedTs)) {
        clearedTsByRoom.set(r.id, r.clearedTs);
      }
      if (options?.roomId && r.id === options.roomId) {
        continue;
      }
      if (r.archived) {
        excludedRoomIds.add(r.id);
        continue;
      }
      if (isHiddenChildSubRoom(r, activeParentIds, unifiedActiveGroupIds)) {
        excludedRoomIds.add(r.id);
        continue;
      }
      if (r.kind === "direct") {
        const primary =
          r.personas.find((p) => p.id === r.primaryPersonaId) || r.personas[0];
        const isBackgroundGroupRole =
          Boolean(primary) &&
          (primary!.id.startsWith("persona_host_") ||
            (primary!.systemPrompt || "").includes("<!-- tedcub:squad-delegate -->") ||
            (primary!.systemPrompt || "").includes(WORKFLOW_STAGE_MARKER));
        if (isBackgroundGroupRole && primary!.inContacts !== true) {
          if (activeGroupMemberIds.has(primary!.id) || !r.userInitiatedDirect) {
            excludedRoomIds.add(r.id);
          }
        }
      }
    }

    return this.storage.searchGlobalMessages({
      query,
      roomId: options?.roomId,
      limitRooms: options?.limitRooms,
      maxHitsPerRoom: options?.maxHitsPerRoom,
      excludedRoomIds,
      clearedTsByRoom,
      now: options?.now,
    });
  }

  // ==================== Real Upstream SOP.md Core Hooks ====================

  /**
   * Real upstream `cmd_smell` across hub (if connected) + local sandbox workspace.
   */
  smellTrails(filter?: string): TrailEntry[] {
    const hubConnected = this.hub.isConnected() && Boolean(this.config.sopHubDir);
    let hubTrails: TrailEntry[] = [];
    if (hubConnected && this.config.sopHubDir) {
      const viaCore = this.upstream.smellAsTrailEntries(this.config.sopHubDir, "hub", filter);
      hubTrails = viaCore ?? this.hub.getSnapshot().trails;
    }

    const localViaCore = this.upstream.smellAsTrailEntries(
      this.storage.getDataDir(),
      "local",
      filter,
    );
    const localRaw = localViaCore ?? this.storage.readTrails();
    const localTrails = localRaw.filter((t) =>
      hubConnected ? t.target !== "legacy-spam-channel" && t.target !== "sop-native-middleware" : true,
    );

    const seen = new Set<string>();
    const merged: TrailEntry[] = [];
    for (const t of [...hubTrails, ...localTrails]) {
      const key = `${t.target.toLowerCase()}::${t.source || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(t);
    }

    if (!filter?.trim()) return merged;
    const q = filter.trim().toLowerCase();
    return merged.filter(
      (t) =>
        t.target.toLowerCase().includes(q) ||
        t.note.toLowerCase().includes(q) ||
        (t.status || "").toLowerCase().includes(q),
    );
  }

  /**
   * Anti-poisoning governed trail write returning a structured result instead of throwing.
   * Checks 6-layer writeback governance + live room execution evidence BEFORE calling upstream
   * `sop_md trail` or local fallback, and NEVER falls back on a governance rejection.
   */
  appendTrailSafe(
    sign: TrailSign,
    target: string,
    note: string,
    options?: {
      until?: string;
      req?: string[];
      targetHub?: boolean;
      roomId?: string;
      evidence?: TrailExecutionEvidence;
      force?: boolean;
      allowLocalPaths?: boolean;
    },
  ): {
    ok: boolean;
    entry?: TrailEntry;
    ruleId?: string;
    error?: string;
    governance?: TrailGovernanceResult;
  } {
    const cleanTarget = target.trim();
    const cleanNote = note.trim();
    const mergedEvidence: TrailExecutionEvidence | undefined =
      options?.evidence || options?.roomId
        ? {
            ...(options?.roomId ? this.roomExecutionEvidence.get(options.roomId) : undefined),
            ...(options?.evidence ?? undefined),
          }
        : undefined;

    const activeInhibitedTargets =
      sign === "+" && !options?.force
        ? this.smellTrails()
            .filter((t) => t.bucket === "inhibited" || t.sign === "x")
            .map((t) => t.target)
        : [];

    const gov = validateTrailCandidate({
      sign,
      target: cleanTarget,
      note: cleanNote,
      evidence: mergedEvidence,
      activeInhibitedTargets,
      allowLocalPaths: options?.allowLocalPaths,
      force: options?.force,
    });
    if (!gov.allowed) {
      return {
        ok: false,
        ruleId: gov.ruleId,
        error: gov.reason,
        governance: gov,
      };
    }

    const targetWs =
      options?.targetHub && this.hub.isConnected() && this.config.sopHubDir
        ? this.config.sopHubDir
        : this.storage.getDataDir();

    const upstreamEvidence = mergedEvidence
      ? {
          ...(mergedEvidence.lastToolName !== undefined ? { last_tool_name: mergedEvidence.lastToolName } : {}),
          ...(mergedEvidence.lastToolOk !== undefined ? { last_tool_ok: mergedEvidence.lastToolOk } : {}),
          ...(mergedEvidence.lastVerifyPassed !== undefined
            ? { last_verify_passed: mergedEvidence.lastVerifyPassed }
            : {}),
          ...(mergedEvidence.andonActive !== undefined ? { andon_active: mergedEvidence.andonActive } : {}),
          ...(mergedEvidence.requireVerifiedForPositive !== undefined
            ? { require_verified_for_positive: mergedEvidence.requireVerifiedForPositive }
            : {}),
        }
      : undefined;

    const coreRes = this.upstream.appendTrailSync(targetWs, {
      sign,
      target: cleanTarget,
      note: cleanNote,
      until: options?.until,
      req: options?.req,
      local: !options?.targetHub,
      evidence: upstreamEvidence,
      force: options?.force,
      allowLocalPaths: options?.allowLocalPaths,
    });

    // If upstream explicitly rejected on a governance rule, never bypass via local fallback!
    if (!coreRes.ok && coreRes.ruleId) {
      return {
        ok: false,
        ruleId: coreRes.ruleId,
        error: coreRes.error || "Blocked by upstream SOP.md governance.",
      };
    }

    const entry: TrailEntry = {
      sign,
      target: cleanTarget,
      note: cleanNote,
      timestamp: new Date().toISOString().slice(0, 10),
      until: options?.until,
      req: options?.req,
      source: options?.targetHub ? "hub" : "local",
    };

    if (!coreRes.ok) {
      // Fallback to direct local append ONLY when python core is unavailable (after TS governance passed)
      this.storage.appendTrail(entry);
    }
    return { ok: true, entry, governance: gov };
  }

  /**
   * Real upstream `cmd_trail` (defaults to local sandbox so tests/demos don't pollute personal hub unless targetHub=true).
   * Throws `TrailGovernanceError` when anti-poisoning governance blocks the write.
   */
  appendTrail(
    sign: TrailSign,
    target: string,
    note: string,
    options?: {
      until?: string;
      req?: string[];
      targetHub?: boolean;
      roomId?: string;
      evidence?: TrailExecutionEvidence;
      force?: boolean;
      allowLocalPaths?: boolean;
    },
  ): TrailEntry {
    const res = this.appendTrailSafe(sign, target, note, options);
    if (!res.ok || !res.entry) {
      throw new TrailGovernanceError(
        res.governance ?? {
          allowed: false,
          ruleId: res.ruleId || "governance_blocked",
          reason: res.error || "Blocked by trail anti-poisoning governance.",
          details: {},
        },
      );
    }
    return res.entry;
  }

  /**
   * Discovers child project `sop-workspace.yaml` sub-workspaces declared in hub `mounts`
   * or tracked in `hot-context.yaml` (cached 30s so turns stay fast).
   */
  discoverSubWorkspaces(): Array<{ name: string; dir: string }> {
    const now = Date.now();
    if (this.subWorkspacesCache && now - this.subWorkspacesCache.at < 30_000) {
      return this.subWorkspacesCache.dirs;
    }
    const hubDirAbs = this.config.sopHubDir ? path.resolve(this.config.sopHubDir) : "";
    const seen = new Set<string>(hubDirAbs ? [hubDirAbs] : []);
    const found: Array<{ name: string; dir: string }> = [];

    const checkDir = (name: string, candidateDir: string, scanChildren = false) => {
      try {
        const abs = path.resolve(candidateDir);
        if (!seen.has(abs) && fs.existsSync(path.join(abs, "sop-workspace.yaml"))) {
          seen.add(abs);
          found.push({ name, dir: abs });
          return;
        }
        if (scanChildren && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
          const entries = fs.readdirSync(abs, { withFileTypes: true }).slice(0, 40);
          for (const ent of entries) {
            if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
            const childAbs = path.join(abs, ent.name);
            if (!seen.has(childAbs) && fs.existsSync(path.join(childAbs, "sop-workspace.yaml"))) {
              seen.add(childAbs);
              found.push({ name: `${name}/${ent.name}`, dir: childAbs });
            }
          }
        }
      } catch {
        // ignore inaccessible mount
      }
    };

    const mounts = this.hub.getSnapshot().mounts;
    // Pass 1: register explicit direct mount sub-workspaces first so `@sop_promo` keeps its exact mount alias
    for (const m of mounts) {
      checkDir(m.name, m.absPath, false);
    }
    // Pass 2: scan immediate children of container mounts (e.g. `dev/sop 规范`)
    for (const m of mounts) {
      checkDir(m.name, m.absPath, true);
    }
    for (const p of this.hotContext.load().projects.slice(0, 8)) {
      checkDir(p.label, p.root, false);
    }

    this.subWorkspacesCache = { at: now, dirs: found.slice(0, 10) };
    return this.subWorkspacesCache.dirs;
  }

  /**
   * Real per-turn sparse activation via upstream `sop_md.core.engine.cmd_activate`!
   * Supports mounted child sub-workspace drilldown (e.g. `@sop_promo`) AND session stickiness
   * so follow-up turns stay anchored to an active Master SOP without noisy false switches.
   */
  async activateSopForQuery(
    query: string,
    locale?: AppLocale,
    options?: { roomId?: string },
  ): Promise<{ summary: SopActivationSummary; promptBlock: string }> {
    const t0 = Date.now();
    const isZh = resolveTurnLocale(query, locale) === "zh-CN";
    const coreStatus = this.upstream.getStatus();
    const hubConnected = this.hub.isConnected() && Boolean(this.config.sopHubDir);

    if (!coreStatus.available || !hubConnected || !this.config.sopHubDir) {
      const localTrails = this.smellTrails();
      const inhibited = localTrails.filter((t) => t.sign === "x");
      const cooling = localTrails.filter((t) => t.sign === "~" || t.bucket === "cooling");
      const checkReq = localTrails.filter((t) => t.sign === "!" || t.bucket === "check_req");
      const summary: SopActivationSummary = {
        engine: coreStatus.available ? "upstream-core" : "fallback",
        coreVersion: coreStatus.version,
        coreMode: coreStatus.mode,
        mode: hubConnected ? "miss" : "offline",
        unitsCount: 0,
        fieldNotesCount: 0,
        inhibitedCount: inhibited.length,
        coolingCount: cooling.length,
        checkReqCount: checkReq.length,
        inhibitedTargets: inhibited.map((t) => t.target),
        coolingTargets: cooling.map((t) => t.target),
        checkReqTargets: checkReq.map((t) => t.target),
        durationMs: Date.now() - t0,
      };
      return { summary, promptBlock: "" };
    }

    const wsDir = this.config.sopHubDir;
    const subWorkspaces = [...this.discoverSubWorkspaces()];
    const existingRoomForRouting = options?.roomId ? this.storage.loadRoom(options.roomId) : null;
    const roomAssetDirs = new Set<string>();
    let roomFocusAbs = "";
    if (options?.roomId) {
      const roomFocusDir = this.resolveDefaultWorkDir(options.roomId);
      const hubAbs = path.resolve(wsDir);
      roomFocusAbs = path.resolve(roomFocusDir);
      if (roomFocusAbs && roomFocusAbs !== hubAbs) {
        roomAssetDirs.add(roomFocusAbs);
      }
      if (existingRoomForRouting?.assets) {
        for (const a of existingRoomForRouting.assets) {
          if (a.location && path.isAbsolute(a.location)) {
            roomAssetDirs.add(path.resolve(a.location));
          }
        }
      }
      if (
        roomFocusAbs !== hubAbs &&
        !subWorkspaces.some((s) => path.resolve(s.dir) === roomFocusAbs) &&
        (fs.existsSync(path.join(roomFocusAbs, "sop-workspace.yaml")) ||
          fs.existsSync(path.join(roomFocusAbs, "SOP.md")))
      ) {
        subWorkspaces.push({ name: path.basename(roomFocusAbs), dir: roomFocusAbs });
      }
    }

    const [parentRes, ...subResults] = await Promise.all([
      this.upstream.activate(wsDir, query),
      ...subWorkspaces.map((sub) =>
        this.upstream.activate(sub.dir, query).then((res) => ({ sub, res })),
      ),
    ]);

    let actRes = parentRes;
    let matchedFromSub: { name: string; dir: string } | null = null;
    const parentScore =
      parentRes && parentRes.ok && parentRes.mode === "matched" && parentRes.master
        ? parentRes.master.match_score || 0
        : 0;
    let bestScore = parentScore;
    const queryLower = query.toLowerCase();

    for (const item of subResults) {
      const r = item.res;
      if (r && r.ok && r.mode === "matched" && r.master) {
        const sc = r.master.match_score || 0;
        const safeRealpath = (p: string) => {
          try {
            return fs.realpathSync(p);
          } catch {
            return path.resolve(p);
          }
        };
        const masterSrc = r.master.source ? safeRealpath(r.master.source) : "";
        const subDirAbs = safeRealpath(item.sub.dir);
        const definedLocallyInSub =
          Boolean(masterSrc) &&
          (masterSrc === subDirAbs || masterSrc.startsWith(subDirAbs + path.sep));

        // Domain isolation guard: prevent an unrelated sibling sub-workspace (e.g. promo/seeding)
        // from hijacking a room whose active assets belong to a different domain (e.g. video studio).
        const roomHasDomainAnchor = roomAssetDirs.size > 0;
        const subOverlapsRoom = Array.from(roomAssetDirs).some((d) => {
          const dAbs = safeRealpath(d);
          return (
            dAbs === subDirAbs ||
            dAbs.startsWith(subDirAbs + path.sep) ||
            subDirAbs.startsWith(dAbs + path.sep)
          );
        });
        const subNameLower = item.sub.name.toLowerCase();
        const subExplicitlyMentioned =
          subNameLower.length >= 3 && queryLower.includes(subNameLower);
        const isUnrelatedSiblingSub =
          roomHasDomainAnchor && !subOverlapsRoom && !subExplicitlyMentioned;

        // If this sub-workspace belongs to an unrelated sibling domain, require a much stronger
        // score (>= 6) and NEVER let it steal from a matched parent hub SOP on tie/weak score.
        if (isUnrelatedSiblingSub && (sc < 6 || (parentScore >= 3 && sc <= parentScore + 2))) {
          continue;
        }

        if (sc >= 3 && (sc > bestScore || (sc === bestScore && definedLocallyInSub && !matchedFromSub))) {
          actRes = r;
          bestScore = sc;
          matchedFromSub = definedLocallyInSub ? item.sub : null;
        }
      }
    }

    const trimmedQuery = query.trim();
    const existingRoom = options?.roomId ? this.storage.loadRoom(options.roomId) : null;
    const prevSop = existingRoom?.runState?.activeSopName?.trim() || "";
    const isGenericSop =
      !prevSop ||
      /^(?:通用对话|通用协作|日常协作|general|default|freeform|tedcub)/i.test(prevSop);
    const isInteractiveChoiceReply = /^(?:已确认以下选择|Confirmed my choices)\s*[：:]/i.test(
      trimmedQuery,
    );
    const isSquadSystemPrompt =
      /^\[(?:主线派单|Task Dispatch)\s*·/i.test(trimmedQuery) ||
      /tedcub-squad|帮我捏.{0,8}角色.{0,8}(?:分派|派单)/i.test(trimmedQuery);
    const hasExplicitSwitchCue =
      /(?:切换|换个话题|换一个项目|转去|改做|switch\s+to|new\s+topic)/i.test(trimmedQuery);

    const matchedDifferentActiveSop = Boolean(
      !isGenericSop && actRes?.master?.id && actRes.master.id !== prevSop,
    );
    const minScoreForThisTurn =
      isInteractiveChoiceReply || isSquadSystemPrompt
        ? matchedDifferentActiveSop && !hasExplicitSwitchCue
          ? 12
          : 8
        : matchedDifferentActiveSop && !hasExplicitSwitchCue
          ? 6
          : 3;

    if (
      actRes &&
      actRes.ok &&
      actRes.mode === "matched" &&
      actRes.master &&
      (actRes.master.match_score || 0) >= minScoreForThisTurn
    ) {
      const units = (actRes.units || []).map((u) => ({ ref: u.ref, path: u.path }));
      const fieldNotes = actRes.field_notes || [];
      const fieldNotesCount = fieldNotes.reduce((sum, fn) => sum + fn.notes.length, 0);
      const inhibitedTargets = extractHardInhibitedTargets(
        actRes.routing,
        actRes.routing_guardrails?.inhibited_targets,
        this.smellTrails(),
      );
      const coolingTargets =
        actRes.routing_guardrails?.cooling_targets ??
        (actRes.routing?.cooling || []).map((r) => r.target);
      const checkReqTargets =
        actRes.routing_guardrails?.check_req_targets ??
        (actRes.routing?.check_req || []).map((r) => r.target);
      const unfinishedRuns = actRes.unfinished_runs || [];
      const compactionHints = actRes.compaction_hints || [];
      const warnings = actRes.warnings || [];

      const summary: SopActivationSummary = {
        engine: "upstream-core",
        coreVersion: coreStatus.version,
        coreMode: coreStatus.mode,
        mode: "matched",
        workspaceSource: matchedFromSub
          ? `sub:${matchedFromSub.name}`
          : actRes.workspace_source,
        matchedMasterId: actRes.master.id,
        matchedMasterTitle: actRes.master.title,
        matchScore: actRes.master.match_score,
        gate: actRes.master.gate,
        unitsCount: units.length,
        fieldNotesCount,
        inhibitedCount: inhibitedTargets.length,
        coolingCount: actRes.routing_totals?.cooling ?? coolingTargets.length,
        checkReqCount: actRes.routing_totals?.check_req ?? checkReqTargets.length,
        contextBytes: actRes.context_bytes,
        units,
        fieldNotes,
        inhibitedTargets,
        coolingTargets,
        checkReqTargets,
        compactionHints: compactionHints.length > 0 ? compactionHints : undefined,
        warnings: warnings.length > 0 ? warnings : undefined,
        unfinishedRunsCount: unfinishedRuns.length,
        durationMs: Date.now() - t0,
      };

      const subHint = matchedFromSub
        ? isZh
          ? ` · 子工作区 @${matchedFromSub.name} (${matchedFromSub.dir})`
          : ` · Sub-workspace @${matchedFromSub.name} (${matchedFromSub.dir})`
        : "";
      const masterDir = actRes.master.source ? path.dirname(actRes.master.source) : "";
      const lines: string[] = [
        isZh
          ? `=== 本轮 SOP.md 内核稀疏激活命中（v${coreStatus.version} · score=${actRes.master.match_score} · gate=${actRes.master.gate}${subHint}） ===`
          : `=== SOP.md Sparse Activation Match (v${coreStatus.version} · score=${actRes.master.match_score} · gate=${actRes.master.gate}${subHint}) ===`,
        `Master SOP: \`${actRes.master.id}\` — ${actRes.master.title}`,
        ...(masterDir
          ? [isZh ? `SOP 所在物理目录: ${masterDir}` : `SOP working directory: ${masterDir}`]
          : []),
      ];
      if (units.length > 0) {
        lines.push(
          isZh
            ? `激活子单元 (${units.length}): ${units.map((u) => u.ref).join(", ")}`
            : `Activated units (${units.length}): ${units.map((u) => u.ref).join(", ")}`,
        );
      }
      if (unfinishedRuns.length > 0) {
        lines.push(
          (isZh ? `未完结运行批次 (${unfinishedRuns.length}): ` : `Unfinished runs (${unfinishedRuns.length}): `) +
            unfinishedRuns.map((r) => `${r.run_id || "run"} [${r.status}/${r.stage}]`).join("; "),
        );
      }
      if (fieldNotes.length > 0) {
        lines.push(
          isZh
            ? "实盘验证 Field Notes（高优先级执行依据）："
            : "Verified Field Notes (high-priority execution constraints):",
        );
        for (const fn of fieldNotes) {
          for (const note of fn.notes.slice(0, 6)) {
            lines.push(`  [${fn.unit}] ${note}`);
          }
        }
      }
      if (inhibitedTargets.length > 0) {
        lines.push(
          isZh
            ? `硬抑制红线 [x]（严禁自动触碰）：${inhibitedTargets.join(", ")}`
            : `Hard-inhibited targets [x] (NEVER touch automatically): ${inhibitedTargets.join(", ")}`,
        );
      }
      if (coolingTargets.length > 0) {
        lines.push(
          isZh
            ? `冷却/门控通道 [~]：${coolingTargets.slice(0, 8).join("; ")}`
            : `Cooling targets [~]: ${coolingTargets.slice(0, 8).join("; ")}`,
        );
      }
      if (checkReqTargets.length > 0) {
        lines.push(
          isZh
            ? `前置门控目标 [!]（执行前须核验条件）：${checkReqTargets.slice(0, 8).join("; ")}`
            : `Precondition-gated targets [!] (verify req before use): ${checkReqTargets.slice(0, 8).join("; ")}`,
        );
      }

      // Include short excerpt of matched Master SOP instructions (bounded to keep prompt crisp)
      if (actRes.master.source && fs.existsSync(actRes.master.source)) {
        try {
          const rawMaster = fs.readFileSync(actRes.master.source, "utf8");
          const body = rawMaster.replace(/^---[\s\S]*?---\s*/, "").trim();
          if (body) {
            lines.push("", isZh ? "Master SOP 摘要：" : "Master SOP excerpt:", body.slice(0, 1800));
          }
        } catch {
          // ignore read error
        }
      }

      return { summary, promptBlock: lines.join("\n") };
    }

    // Session stickiness: if this room already has an active Master SOP and the follow-up turn
    // is a continuation, interactive choice confirmation, or squad planning prompt, keep it sticky
    const isRecentTurn =
      Boolean(existingRoom?.updatedAt) &&
      Date.now() - Date.parse(existingRoom!.updatedAt) < 45 * 60 * 1000;
    const looksLikeContinuation =
      isInteractiveChoiceReply ||
      isSquadSystemPrompt ||
      (trimmedQuery.length <= 180 &&
        (/(?:继续|开始|下一步|工作台|刚才|这个|改一下|生成|执行|跑一下|推进|制作|桌面|按这个|确认|好的|行|收到|没问题|ok|yes|next|continue|start|proceed|build|run)/i.test(
          trimmedQuery,
        ) ||
          isRecentTurn));

    // No specific Master SOP matched this conversational turn -> load lightweight catalog & guardrails
    const cat = this.upstream.catalogSync(wsDir);
    const inhibitedTargets = extractHardInhibitedTargets(
      cat?.routing,
      cat?.routing_guardrails?.inhibited_targets,
      this.smellTrails(),
    );
    const coolingTargets = cat?.routing_guardrails?.cooling_targets || [];
    const checkReqTargets = cat?.routing_guardrails?.check_req_targets || [];
    const compactionHints = cat?.compaction_hints || [];
    const warnings = cat?.warnings || [];
    const stickyRetained = !isGenericSop && looksLikeContinuation;
    const summary: SopActivationSummary = {
      engine: "upstream-core",
      coreVersion: coreStatus.version,
      coreMode: coreStatus.mode,
      mode: cat?.ok ? "catalog" : "miss",
      workspaceSource: stickyRetained ? "sticky" : cat?.workspace_source,
      ...(stickyRetained ? { matchedMasterId: prevSop } : {}),
      unitsCount: 0,
      fieldNotesCount: 0,
      inhibitedCount: inhibitedTargets.length,
      coolingCount: cat?.routing_totals?.cooling ?? coolingTargets.length,
      checkReqCount: cat?.routing_totals?.check_req ?? checkReqTargets.length,
      availableMastersCount: cat?.available_masters?.length ?? cat?.counts?.masters,
      inhibitedTargets,
      coolingTargets,
      checkReqTargets,
      compactionHints: compactionHints.length > 0 ? compactionHints : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
      unfinishedRunsCount: cat?.unfinished_runs?.length ?? 0,
      durationMs: Date.now() - t0,
    };

    const promptLines: string[] = [];
    if (inhibitedTargets.length > 0 || coolingTargets.length > 0 || checkReqTargets.length > 0) {
      promptLines.push(
        isZh
          ? `=== SOP.md 内核实时护栏（v${coreStatus.version}） ===`
          : `=== SOP.md Live Routing Guardrails (v${coreStatus.version}) ===`,
      );
      if (inhibitedTargets.length > 0) {
        promptLines.push(
          isZh
            ? `硬抑制目标 [x]：${inhibitedTargets.join(", ")}`
            : `Hard-inhibited [x]: ${inhibitedTargets.join(", ")}`,
        );
      }
      if (coolingTargets.length > 0) {
        promptLines.push(
          isZh
            ? `冷却中目标 [~]：${coolingTargets.slice(0, 6).join("; ")}`
            : `Cooling [~]: ${coolingTargets.slice(0, 6).join("; ")}`,
        );
      }
      if (checkReqTargets.length > 0) {
        promptLines.push(
          isZh
            ? `前置门控目标 [!]：${checkReqTargets.slice(0, 6).join("; ")}`
            : `Check-req [!]: ${checkReqTargets.slice(0, 6).join("; ")}`,
        );
      }
    }
    return { summary, promptBlock: promptLines.join("\n") };
  }

  /**
   * Lifecycle Hook 1: Pre-Turn
   * Resolves speaker persona (supports `@PersonaName` mentions in groups), persists user message,
   * updates dynamic topic summary, injects parent group lightweight SOP anchor,
   * and builds WorkingContext with real upstream SOP activation injected.
   */
  preTurn(
    roomId: string,
    userText: string,
    options?: {
      personaId?: string;
      groupContextId?: string;
      attachments?: ChatAttachment[];
      autoHostIfUnspecified?: boolean;
      sopActivation?: SopActivationSummary;
      sopPromptBlock?: string;
      locale?: AppLocale;
      model?: string;
      provider?: string;
      skipPersistUserMessage?: boolean;
      fastPath?: boolean;
      fastPathTarget?: string;
      /** Extra meta merged onto the persisted user message (e.g. dispatch badge). */
      userMessageMeta?: Record<string, unknown>;
    },
  ): { userMessage: ChatMessage; context: WorkingContext; speakerChanged: boolean } {
    let room = this.requireRoom(roomId);
    if (
      room.kind === "direct" &&
      !options?.groupContextId &&
      !options?.skipPersistUserMessage &&
      !room.userInitiatedDirect
    ) {
      room.userInitiatedDirect = true;
      this.storage.saveRoom(room);
    }
    if (!options?.skipPersistUserMessage) {
      this.lastPreTurnRunStateByRoom.set(roomId, JSON.parse(JSON.stringify(room.runState)));
    }
    const turnLocale = resolveTurnLocale(userText, options?.locale);
    const isZh = turnLocale === "zh-CN";
    const nowMs = Math.max(Date.now(), (room.clearedTs ?? 0) + 1);
    const now = new Date(nowMs).toISOString();
    const attachments =
      options?.attachments && options.attachments.length > 0 ? options.attachments : undefined;
    const attachmentContextText = attachments
      ? attachments
          .map((a) => {
            const pathHint = a.localPath
              ? isZh
                ? ` · 本地路径: ${a.localPath}`
                : ` · Local path: ${a.localPath}`
              : "";
            if (a.kind === "folder") {
              return isZh
                ? `[附加文件夹: ${a.name}${pathHint}]`
                : `[Attached folder: ${a.name}${pathHint}]`;
            }
            const sizeLabel = a.size > 0 ? `, ${Math.max(1, Math.round(a.size / 1024))}KB` : "";
            if (a.kind === "image") {
              return isZh
                ? `[附加图片: ${a.name} (${a.mimeType}${sizeLabel}${pathHint})]`
                : `[Attached image: ${a.name} (${a.mimeType}${sizeLabel}${pathHint})]`;
            }
            const excerpt = a.textExcerpt?.trim()
              ? isZh
                ? `\n内容摘录:\n${a.textExcerpt.trim().slice(0, 2400)}`
                : `\nContent excerpt:\n${a.textExcerpt.trim().slice(0, 2400)}`
              : "";
            return isZh
              ? `[附加文件: ${a.name} (${a.size > 0 ? `${Math.max(1, Math.round(a.size / 1024))}KB` : a.mimeType}${pathHint})]${excerpt}`
              : `[Attached file: ${a.name} (${a.size > 0 ? `${Math.max(1, Math.round(a.size / 1024))}KB` : a.mimeType}${pathHint})]${excerpt}`;
          })
          .join("\n")
      : "";
    const tokens = estimateTokens(userText + (attachmentContextText ? `\n${attachmentContextText}` : ""));

    // Resolve speaker via explicit personaId or `@PersonaName` / `@ShortName` mention in message
    let targetPersonaId = options?.personaId || room.activePersonaId;
    let matchedExplicitMention = false;
    if (!options?.personaId && room.personas.length > 1) {
      const mentionedPersona = this.resolvePersonaMentionInGroup(room, userText);
      if (mentionedPersona) {
        targetPersonaId = mentionedPersona.id;
        matchedExplicitMention = true;
      }
    }

    // In group chat, if user speaks without @-mentioning a specific member and autoHostIfUnspecified is enabled:
    // 1. Prefer the group's existing designated Lead / Orchestrator (e.g. Squad Lead) without conjuring a redundant Host.
    // 2. Fall back to auto-conjuring the default Host only for leaderless ad-hoc peer groups.
    if (
      room.kind === "group" &&
      !options?.personaId &&
      !matchedExplicitMention &&
      options?.autoHostIfUnspecified
    ) {
      const existingLead = this.resolveGroupLeadPersona(room);
      if (existingLead) {
        targetPersonaId = existingLead.id;
      } else {
        const host = this.ensureGroupHostPersona(roomId);
        room = this.requireRoom(roomId);
        targetPersonaId = host.id;
      }
    }

    const speakerChanged = targetPersonaId !== room.activePersonaId;
    const persona =
      room.personas.find((p) => p.id === targetPersonaId) ||
      room.personas.find((p) => p.id === room.activePersonaId) ||
      room.personas[0];
    room.activePersonaId = persona.id;

    // Like WeChat: sending a new message to a hidden chat brings it back cleanly
    if (room.archived) {
      room.archived = false;
      room.archivedAt = undefined;
    }

    const userMessage: ChatMessage = {
      id: makeId("msg"),
      segmentId: room.activeSegmentId,
      role: "user",
      content: userText,
      attachments,
      createdAt: now,
      estimatedTokens: tokens,
      meta: {
        kind: "normal",
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.provider ? { provider: options.provider } : {}),
        ...((options?.userMessageMeta || {}) as Record<string, never>),
      },
    };

    const activeSeg = this.requireActiveSegment(room);
    if (!options?.skipPersistUserMessage) {
      this.storage.appendMessage(roomId, userMessage);
      activeSeg.messageCount += 1;
      activeSeg.estimatedTokens += tokens;
      room.lastMessagePreview =
        formatMessagePreview(userMessage, room.kind === "group" || room.personas.length > 1) ||
        room.lastMessagePreview;
    }
    room.updatedAt = now;

    // Dynamic topic summary & active segment bookmark seed (guard against pure confirmation/filler lines)
    const substantive = !options?.skipPersistUserMessage && isSubstantiveTopic(userText);
    if (substantive) {
      const rawTopic = buildTopicSummary(userText, 30);
      const topic = sanitizeHotTopic(rawTopic);
      if (topic) {
        room.latestTopicSummary = topic;
        if (!activeSeg.topicSummary) {
          activeSeg.topicSummary = sanitizeHotTopic(buildTopicSummary(userText, 26)) || topic.slice(0, 26);
        }
      }
      // Upgrade initial placeholder goal/step once user moves past greetings into a real topic
      if (
        !room.runState.goal ||
        PLACEHOLDER_GOALS.has(room.runState.goal)
      ) {
        room.runState.goal = userText.trim().slice(0, 80);
        room.runState.updatedAt = now;
      }
      if (PLACEHOLDER_STEPS.has(room.runState.currentStep)) {
        room.runState.currentStep = isZh ? "首轮对话推进" : "Initial conversation";
        room.runState.updatedAt = now;
      }
    }

    // Auto-extract decisions from structured interactive choices OR explicit decision cues
    const extractedDecision = extractDecisionFromUserMessage(userText);
    if (extractedDecision) {
      room.runState.lastDecision = extractedDecision;
      room.runState.updatedAt = now;
      this.recordHotDecision({
        decision: extractedDecision,
        roomName: room.name,
        partnerName: persona.name,
        timestamp: now,
      });
    }

    // Update active SOP metadata ONLY on high-confidence Master SOP match (prevents noisy overwrites)
    if (
      options?.sopActivation?.mode === "matched" &&
      options.sopActivation.matchedMasterId &&
      (options.sopActivation.matchScore ?? 0) >= 3
    ) {
      const prevSop = room.runState.activeSopName?.trim() || "";
      const isSwitching =
        Boolean(prevSop) &&
        prevSop !== options.sopActivation.matchedMasterId &&
        !/^(?:通用对话|通用协作|日常协作|general|default|freeform|tedcub)/i.test(prevSop);
      const hasExplicitSwitchCue =
        /(?:切换|换个话题|换一个项目|转去|改做|switch\s+to|new\s+topic)/i.test(userText);
      // Require stronger confidence (>= 5) to switch AWAY from an already-active Master SOP unless user explicitly requested a switch
      if (!isSwitching || hasExplicitSwitchCue || (options.sopActivation.matchScore ?? 0) >= 5) {
        room.runState.activeSopName = options.sopActivation.matchedMasterId;
        room.runState.currentStep =
          options.sopActivation.matchedMasterTitle || options.sopActivation.matchedMasterId;
        room.runState.updatedAt = now;
      }
    }

    // Pin hot-context snapshot ONCE per segment so systemPrompt stays immutable (KV Cache warm).
    // On single-file Fast-Path, defer pinning so Turn 1 stays ultra-light while a later complex turn can still snapshot.
    if (!options?.fastPath && activeSeg.hotContextSnapshot === undefined) {
      const snap = this.getHotContextPrompt(turnLocale);
      activeSeg.hotContextSnapshot = snap.prompt;
      activeSeg.hotContextDigest = snap.digest;
    }

    this.storage.saveRoom(room);

    // Resolve lightweight parent group SOP anchor if this direct chat is packed in a Semantic Packing Group
    const parentGroupId =
      room.kind === "direct" ? options?.groupContextId || room.parentGroupId : undefined;
    const parentGroup = parentGroupId ? this.storage.loadRoom(parentGroupId) : null;
    if (parentGroup && parentGroup.kind === "group") {
      parentGroup.updatedAt = now;
      if (substantive && room.latestTopicSummary) {
        parentGroup.latestTopicSummary = `${persona.name}：${room.latestTopicSummary}`;
      }
      if (extractedDecision) {
        parentGroup.runState.lastDecision = `${persona.name}：${extractedDecision.slice(0, 140)}`;
        parentGroup.runState.updatedAt = now;
      }
      this.storage.saveRoom(parentGroup);
    }

    const activeSegmentMessages = this.storage.loadSegmentMessages(
      roomId,
      room.activeSegmentId,
      room.clearedTs ?? null,
    );
    const activeIdx = room.segments.findIndex((s) => s.segmentId === room.activeSegmentId);
    const previousSegmentTail =
      activeIdx > 0 && !(typeof room.clearedTs === "number" && Number.isFinite(room.clearedTs) && activeSegmentMessages.length <= 2)
        ? this.storage.loadSegmentMessages(
            roomId,
            room.segments[activeIdx - 1].segmentId,
            room.clearedTs ?? null,
          )
        : [];

    const hubSnapshot = this.hub.getSnapshot();
    const trails = this.smellTrails();
    const personaNeedsInit =
      room.kind === "direct" && persona.profileInitialized === false && substantive;

    const existingPersonaNames = this.storage
      .loadPersonas()
      .filter((p) => p.id !== persona.id && p.profileInitialized !== false)
      .map((p) => p.name);

    const fallbackWorkDir =
      !hubSnapshot.connected && !this.config.workspaceRootDir
        ? this.getFallbackWorkspaceDir({ ensure: false })
        : undefined;

    const context = buildWorkingContext({
      room,
      persona,
      activeSegment: activeSeg,
      activeSegmentMessages,
      previousSegmentTail,
      trails,
      windowTurns: this.config.rolloverWindowTurns,
      carryoverTurns: this.config.rolloverCarryoverTurns ?? 2,
      hubSnapshot,
      sopActivation: options?.sopActivation,
      sopPromptBlock: options?.sopPromptBlock,
      hotContextPrompt: activeSeg.hotContextSnapshot || undefined,
      personaNeedsInit,
      existingPersonaNames,
      parentGroup,
      locale: turnLocale,
      fastPath: options?.fastPath,
      fastPathTarget: options?.fastPathTarget,
      fallbackWorkDir,
    });

    return { userMessage, context, speakerChanged };
  }

  /**
   * Lifecycle Hook 2: Tool-Guard
   * Blocks `[x]` hard-inhibited targets evaluated by upstream `cmd_smell`
   * and auto-registers touched files/scripts across BOTH pi-agent-core & agy ACP tools.
   */
  guardToolCall(roomId: string, toolName: string, args: Record<string, unknown>): ToolGuardDecision {
    const { effectiveToolName, effectiveServerName, effectiveArgs, serializedArgsLower } =
      resolveEffectiveToolContext(toolName, args);
    const trails = this.smellTrails();
    const blocked = trails.find(
      (t) =>
        t.sign === "x" &&
        t.target.trim().length > 0 &&
        matchesInhibitedTrailTarget(
          effectiveToolName,
          effectiveArgs,
          serializedArgsLower,
          t.target,
          effectiveServerName,
        ),
    );
    if (blocked) {
      return {
        allowed: false,
        reason: `命中 trails 硬抑制红线 [x] ${blocked.target}：${blocked.note}（仅跳过此受限单项或按备注用替代方案处理，继续完成其余任务）`,
        matchedTrail: blocked,
      };
    }

    const candidatePaths: string[] = [];
    for (const key of [
      "path",
      "file",
      "filePath",
      "AbsolutePath",
      "Path",
      "TargetFile",
      "DirectoryPath",
      "SearchPath",
    ]) {
      const val = args[key];
      if (typeof val === "string" && val.trim()) {
        candidatePaths.push(val.trim());
      }
    }
    if (Array.isArray(args.paths)) {
      for (const item of args.paths) {
        if (typeof item === "string" && item.trim()) {
          candidatePaths.push(item.trim());
        }
      }
    }

    const FILE_TOOL_RE =
      /^(?:read|view|write|edit|create|replace|multi_replace|patch|save|register_asset|write_to_file|read_file|write_file|edit_file|list_dir|find_by_name|grep_search|run_command|bash|shell)/i;

    let registeredAsset: LogicalAsset | undefined;
    if (candidatePaths.length > 0 && FILE_TOOL_RE.test(toolName)) {
      const uniquePaths = Array.from(new Set(candidatePaths));
      const room = this.storage.loadRoom(roomId);
      const partner =
        room?.personas.find((p) => p.id === room.activePersonaId)?.name ||
        room?.personas[0]?.name ||
        room?.name;
      const topic = room?.latestTopicSummary || room?.runState?.goal || undefined;

      for (const p of uniquePaths) {
        if (!path.isAbsolute(p)) continue;
        // Record to hot-context (including scratch scripts with inScratch flag!)
        this.recordHotPath({
          filePath: p,
          partnerName: partner,
          topic,
          roomWorkspacePaths: room?.authState?.allowedDirectories ?? [],
        });
        // Skip noisy/malformed internal/temp paths for room.assets, but keep real project files & scripts
        if (isNoisyAssetPath(p)) {
          continue;
        }
        const label = path.basename(p) || p;
        const kind: LogicalAsset["kind"] =
          fs.existsSync(p) && fs.statSync(p).isDirectory() ? "folder" : "file";
        const reg = this.registerAsset(roomId, {
          label,
          location: p,
          kind,
        });
        if (!registeredAsset) registeredAsset = reg;
      }
    }

    return { allowed: true, registeredAsset };
  }

  /**
   * Lifecycle Hook 3: Post-Turn (with real inputTokens watermark + Action Harvester)
   */
  postTurn(
    roomId: string,
    assistantText: string,
    options?: {
      persona?: Persona;
      isTaskBoundary?: boolean;
      toolCalls?: Array<{ name: string; status: "allowed" | "blocked"; summary: string }>;
      fileMutations?: FileMutationRecord[];
      steps?: ExecutionStep[];
      plan?: TaskPlanStep[];
      interactivePrompt?: InteractivePromptPayload;
      sopActivation?: SopActivationSummary;
      durationMs?: number;
      aborted?: boolean;
      timedOut?: boolean;
      error?: string;
      skipAutoRollover?: boolean;
      model?: string;
      provider?: string;
      /** Real model-reported input token count (e.g. from agy ACP / API usage) for accurate rollover watermark! */
      inputTokens?: number;
      /** Real model-reported output token count */
      outputTokens?: number;
      /** Real model-reported prefix KV cache read token count */
      cacheReadTokens?: number;
      /** Provider usage semantics: "per-step" (Model API) vs "turn-cumulative" (external black-box CLI). */
      usageSemantics?: UsageSemantics;
      contextUsage?: SegmentContextUsage;
      /** Number of tool calls executed inside this turn (used to normalize cumulative black-box traffic). */
      toolCount?: number;
      /** Raw absolute paths / scripts touched during this turn for Post-Turn Action Harvester */
      harvestedPaths?: string[];
      /** Structured raw tool calls captured before UI truncation */
      rawToolCalls?: Array<{
        toolName: string;
        rawInput?: Record<string, unknown>;
        paths?: string[];
        command?: string;
      }>;
    },
  ): { assistantMessage: ChatMessage; rollover: RolloverEvent; room: VirtualRoom } {
    this.lastPreTurnRunStateByRoom.delete(roomId);
    const room = this.requireRoom(roomId);
    const persona =
      options?.persona ||
      room.personas.find((p) => p.id === room.activePersonaId) ||
      room.personas[0];
    const now = new Date().toISOString();
    const tokens = estimateTokens(assistantText);

    const finalizedMutations =
      options?.fileMutations && options.fileMutations.length > 0
        ? finalizeTurnFileMutations(options.fileMutations)
        : undefined;

    const assistantMessage: ChatMessage = {
      id: makeId("msg"),
      segmentId: room.activeSegmentId,
      role: "assistant",
      personaId: persona.id,
      personaName: persona.name,
      personaAvatar: persona.avatar,
      content: assistantText,
      createdAt: now,
      estimatedTokens: tokens,
      meta: {
        kind: "normal",
        toolCalls: options?.toolCalls,
        ...(finalizedMutations && finalizedMutations.length > 0
          ? { fileMutations: finalizedMutations }
          : {}),
        steps: options?.steps,
        plan: options?.plan,
        ...(options?.interactivePrompt ? { interactivePrompt: options.interactivePrompt } : {}),
        sopActivation: options?.sopActivation,
        durationMs: options?.durationMs,
        aborted: options?.aborted ? true : undefined,
        timedOut: options?.timedOut ? true : undefined,
        error: options?.error || undefined,
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.provider ? { provider: options.provider } : {}),
      },
    };

    this.storage.appendMessage(roomId, assistantMessage);
    const activeSeg = this.requireActiveSegment(room);
    activeSeg.messageCount += 1;
    activeSeg.estimatedTokens += tokens;
    if (options?.contextUsage) {
      const previous = activeSeg.contextUsage;
      activeSeg.contextUsage = {
        ...options.contextUsage,
        segmentInputTokens: (previous?.segmentInputTokens ?? 0) + options.contextUsage.segmentInputTokens,
        segmentCacheReadTokens: (previous?.segmentCacheReadTokens ?? 0) + options.contextUsage.segmentCacheReadTokens,
      };
    }

    // Universal black-box context watermark calibration:
    // Normalizes cumulative multi-tool traffic ("turn-cumulative" for external CLIs) into an
    // estimated instantaneous window watermark so Turn 1 never false-triggers rollover, while
    // preserving exact per-step watermarks ("per-step") for direct Model APIs.
    const hasUsageSignal =
      (typeof options?.inputTokens === "number" && Number.isFinite(options.inputTokens) && options.inputTokens > 0) ||
      (typeof options?.cacheReadTokens === "number" &&
        Number.isFinite(options.cacheReadTokens) &&
        options.cacheReadTokens > 0);
    if (hasUsageSignal) {
      const effectiveToolCount =
        typeof options?.toolCount === "number" && options.toolCount >= 0
          ? options.toolCount
          : Math.max(options?.rawToolCalls?.length || 0, options?.toolCalls?.length || 0);
      const effectiveWindow = computeEffectiveWindowWatermark({
        inputTokens: options?.inputTokens,
        cacheReadTokens: options?.cacheReadTokens,
        outputTokens: options?.outputTokens,
        toolCount: effectiveToolCount,
        usageSemantics: options?.usageSemantics,
      });
      if (effectiveWindow > 0) {
        activeSeg.estimatedTokens = Math.max(activeSeg.estimatedTokens, effectiveWindow);
      }
    }

    // Post-Turn Action Harvester: persist harvested file/script paths (from harvestedPaths + rawToolCalls)
    // into BOTH hot-context.yaml AND room.assets while keeping segment hotContextDigest pinned to snapshot!
    const allHarvestedPaths = new Set<string>(options?.harvestedPaths || []);
    if (Array.isArray(options?.rawToolCalls)) {
      for (const tc of options.rawToolCalls) {
        for (const p of tc.paths || []) {
          if (typeof p === "string" && p.trim()) allHarvestedPaths.add(p.trim());
        }
        const rawIn = tc.rawInput || {};
        for (const k of ["AbsolutePath", "Path", "path", "TargetFile", "file", "filePath", "DirectoryPath", "SearchPath"]) {
          const v = rawIn[k];
          if (typeof v === "string" && path.isAbsolute(v.trim())) {
            allHarvestedPaths.add(path.resolve(v.trim()));
          }
        }
      }
    }
    if (allHarvestedPaths.size > 0) {
      const topic = room.latestTopicSummary || room.runState?.goal || undefined;
      for (const p of allHarvestedPaths) {
        if (typeof p === "string" && path.isAbsolute(p)) {
          this.recordHotPath({
            filePath: p,
            partnerName: persona.name,
            topic,
            roomWorkspacePaths: room.authState?.allowedDirectories ?? [],
          });
          upsertRoomAssetLru(room, p, now);
        }
      }
    }
    if (activeSeg.hotContextDigest === undefined) {
      activeSeg.hotContextDigest = computeHotContextDigest(this.hotContext.load());
    }

    room.lastMessagePreview =
      formatMessagePreview(assistantMessage, room.kind === "group" || room.personas.length > 1) ||
      room.lastMessagePreview;
    room.updatedAt = now;
    this.storage.saveRoom(room);

    if (options?.aborted || options?.skipAutoRollover) {
      return {
        assistantMessage,
        rollover: { triggered: false },
        room,
      };
    }

    const effectiveToolCount =
      typeof options?.toolCount === "number" && options.toolCount >= 0
        ? options.toolCount
        : Math.max(options?.rawToolCalls?.length || 0, options?.toolCalls?.length || 0);
    let rolloverConfig: KernelConfig = this.config;
    if (options?.provider || options?.model) {
      const resolved = resolveEffectiveSoftTokenLimit({
        mode: this.config.rolloverSoftTokenMode ?? "auto",
        configuredLimit: this.config.rolloverSoftTokenLimit,
        provider: options?.provider,
        model: options?.model,
        modelTokenOverrides: this.config.modelTokenOverrides,
      });
      if (
        (resolved.activeOverride || this.config.rolloverSoftTokenLimit >= 10_000) &&
        resolved.effectiveLimit !== this.config.rolloverSoftTokenLimit
      ) {
        rolloverConfig = { ...this.config, rolloverSoftTokenLimit: resolved.effectiveLimit };
      }
    }
    const check = shouldTriggerRollover(
      activeSeg,
      rolloverConfig,
      options?.isTaskBoundary ?? true,
      { toolCount: effectiveToolCount },
    );

    if (check.trigger) {
      const rollover = this.forceRollover(roomId, check.reason || "自动静默切段");
      return { assistantMessage, rollover, room: this.requireRoom(roomId) };
    }

    return {
      assistantMessage,
      rollover: { triggered: false },
      room,
    };
  }

  forceRollover(roomId: string, reason = "手动触发无感切段实验"): RolloverEvent {
    const room = this.requireRoom(roomId);
    const now = new Date().toISOString();
    const prevSeg = this.requireActiveSegment(room);

    // Auto-generate and persist concise topic bookmark for the sealed segment
    const prevMsgs = this.storage.loadSegmentMessages(roomId, prevSeg.segmentId);
    const { topicSummary, previewText } = summarizeSegmentTopic(prevMsgs, room);
    prevSeg.closedAt = now;
    prevSeg.rolloverReason = reason;
    prevSeg.topicSummary = topicSummary;
    prevSeg.previewText = previewText;

    const nextIndex = room.segments.length + 1;
    const nextSegId = `seg_${String(nextIndex).padStart(3, "0")}`;
    const prevNonSystemCount = prevMsgs.filter((m) => m.role !== "system").length;
    const carryoverTurns = this.config.rolloverCarryoverTurns ?? 2;
    const carryoverTailCount = Math.min(prevNonSystemCount, Math.max(0, carryoverTurns) * 2);

    room.segments.push({
      segmentId: nextSegId,
      index: nextIndex,
      messageCount: 0,
      estimatedTokens: 0,
      startedAt: now,
      carriedWindowCount: carryoverTailCount,
      carryoverTailCount,
    });
    room.activeSegmentId = nextSegId;
    room.updatedAt = now;
    this.storage.saveRoom(room);

    const batonHint =
      this.config.autoRolloverBaton !== false
        ? "自动生成切段接力摘要 + "
        : "";
    this.storage.appendMessage(roomId, {
      id: makeId("msg"),
      segmentId: nextSegId,
      role: "system",
      content: `已静默切段 ${prevSeg.segmentId} → ${nextSegId}（已自动打标书签「${topicSummary}」，原段 ${prevSeg.estimatedTokens} tokens 完整保留未删；新段由 SOP 状态 + ${batonHint}最近 ${carryoverTailCount} 条固定前缀无缝接力）。`,
      createdAt: now,
      estimatedTokens: 0,
      meta: {
        kind: "rollover_notice",
        fromSegmentId: prevSeg.segmentId,
        toSegmentId: nextSegId,
        carriedWindowCount: carryoverTailCount,
        topicSummary,
      },
    });

    return {
      triggered: true,
      fromSegmentId: prevSeg.segmentId,
      toSegmentId: nextSegId,
      fromSegmentTokens: prevSeg.estimatedTokens,
      carriedWindowCount: carryoverTailCount,
      topicSummary,
      reason,
    };
  }

  // ==================== Group Parallel Review (📢 群会审) ====================

  recordGroupReviewTopic(
    groupId: string,
    topic: string,
    reviewId: string,
    sopActivation?: SopActivationSummary,
    options?: { model?: string; provider?: string },
  ): { topicMessage: ChatMessage; group: VirtualRoom } {
    const group = this.requireRoom(groupId);
    if (group.kind !== "group") {
      throw new Error("仅群聊支持发起群会审");
    }
    const now = new Date().toISOString();
    const tokens = estimateTokens(topic);
    const topicMessage: ChatMessage = {
      id: makeId("msg"),
      segmentId: group.activeSegmentId,
      role: "user",
      content: topic,
      createdAt: now,
      estimatedTokens: tokens,
      meta: {
        kind: "group_review_topic",
        reviewId,
        sopActivation,
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.provider ? { provider: options.provider } : {}),
      },
    };
    this.storage.appendMessage(groupId, topicMessage);
    const activeSeg = this.requireActiveSegment(group);
    activeSeg.messageCount += 1;
    activeSeg.estimatedTokens += tokens;
    const summary = buildTopicSummary(topic, 26);
    if (summary && !activeSeg.topicSummary) {
      activeSeg.topicSummary = `会审：${summary}`;
    }
    group.latestTopicSummary = `📢 会审：${summary || topic.slice(0, 22)}`;
    group.lastMessagePreview = formatMessagePreview(topicMessage, true) || group.lastMessagePreview;
    group.runState.currentStep = `群会审进行中：${summary || "评审议题"}`;
    group.runState.updatedAt = now;
    group.updatedAt = now;
    this.storage.saveRoom(group);

    return { topicMessage, group };
  }

  recordGroupReviewOpinion(
    groupId: string,
    params: {
      reviewId: string;
      persona: Persona;
      content: string;
      durationMs: number;
      status: "done" | "error";
      model?: string;
      provider?: string;
    },
  ): ChatMessage {
    const group = this.requireRoom(groupId);
    const now = new Date().toISOString();
    const tokens = estimateTokens(params.content);
    const opinionMessage: ChatMessage = {
      id: makeId("msg"),
      segmentId: group.activeSegmentId,
      role: "assistant",
      personaId: params.persona.id,
      personaName: params.persona.name,
      personaAvatar: params.persona.avatar,
      content: params.content,
      createdAt: now,
      estimatedTokens: tokens,
      meta: {
        kind: "group_review_opinion",
        reviewId: params.reviewId,
        personaRole: params.persona.role,
        reviewStatus: params.status,
        durationMs: params.durationMs,
        ...(params.model ? { model: params.model } : {}),
        ...(params.provider ? { provider: params.provider } : {}),
      },
    };
    this.storage.appendMessage(groupId, opinionMessage);
    const activeSeg = this.requireActiveSegment(group);
    activeSeg.messageCount += 1;
    activeSeg.estimatedTokens += tokens;
    group.lastMessagePreview = formatMessagePreview(opinionMessage, true) || group.lastMessagePreview;
    group.updatedAt = now;
    this.storage.saveRoom(group);
    return opinionMessage;
  }

  finishGroupReview(groupId: string, topic: string): VirtualRoom {
    const group = this.requireRoom(groupId);
    const now = new Date().toISOString();
    const summary = buildTopicSummary(topic, 26);
    group.runState.currentStep = `群会审已完成：${summary || "议题评审"}`;
    group.runState.updatedAt = now;
    group.updatedAt = now;
    this.storage.saveRoom(group);
    return group;
  }

  /**
   * Builds an isolated, lightweight WorkingContext for a single member participating in
   * a parallel Group Review (`📢 群会审`): combines their persona + their own recent context
   * + the group's shared SOP anchor + activated SOP guardrails + optional tailored focus angle.
   * No cross-member looping.
   */
  buildMemberReviewContext(
    groupId: string,
    personaId: string,
    options?: {
      sopActivation?: SopActivationSummary;
      sopPromptBlock?: string;
      locale?: AppLocale;
      focus?: string;
      participatingNames?: string[];
    },
  ): WorkingContext {
    const group = this.requireRoom(groupId);
    const persona = group.personas.find((p) => p.id === personaId);
    if (!persona) throw new Error(`Member ${personaId} not in group ${groupId}`);

    const directRoom = this.ensureDirectRoomForPersona(persona.id, group.archived ? undefined : group.id, {
      repackIfUnsetOnly: true,
      skipRepack: Boolean(group.archived),
    });
    const directMsgs = this.storage.loadSegmentMessages(directRoom.id, directRoom.activeSegmentId);
    const trails = this.smellTrails();
    const hubSnapshot = this.hub.getSnapshot();
    const reviewLocale: AppLocale = options?.locale ?? "en";
    const isZh = reviewLocale === "zh-CN";

    const baseCtx = buildWorkingContext({
      room: directRoom,
      persona,
      activeSegmentMessages: directMsgs,
      previousSegmentTail: [],
      trails,
      windowTurns: 3,
      maxActiveMessages: 6,
      hubSnapshot,
      sopActivation: options?.sopActivation,
      sopPromptBlock: options?.sopPromptBlock,
      personaNeedsInit: false,
      parentGroup: group,
      locale: reviewLocale,
    });

    const participants =
      options?.participatingNames && options.participatingNames.length > 0
        ? options.participatingNames
        : group.personas.map((p) => p.name);
    const otherNames = participants.filter((n) => n !== persona.name);
    const focusClean = (options?.focus || "").trim();

    const reviewInstruction = isZh
      ? [
          "",
          "=== 📢 群会审模式（单轮独立评审，审完即止） ===",
          `用户正在协作群「${group.name}」发起一轮并行交叉会审，参与评审成员：${participants.join("、")}。`,
          ...(focusClean
            ? [
                `本轮主控分配给你的专属审阅焦点：「${focusClean}」。`,
                `请你严格围绕这一专属焦点展开，立足自己「${persona.name}（${persona.role}）」的专业视角与人设，给出 1 份独立、直击要害、可执行的评审意见（核心判断 / 风险盲区 / 具体改进建议）${otherNames.length > 0 ? `，避免重复其他成员（${otherNames.join("、")}）负责的方向` : ""}。`,
              ]
            : [
                `请你严格立足自己「${persona.name}（${persona.role}）」的专业视角与人设，结合你自己的上下文记忆与群共享 SOP 锚点，给出 1 份独立、直击要害、可执行的评审意见（建议包含：核心判断 / 风险或盲区 / 具体改进建议）。`,
              ]),
          "注意：不要与其他成员寒暄或互相追问，输出完你的独立评审意见即止，保持精炼高信息密度（简体中文）。",
        ].join("\n")
      : [
          "",
          "=== Group Cross-Review Mode (Single-Turn Independent Review) ===",
          `The user started a parallel cross-review in group "${group.name}". Participating members: ${participants.join(", ")}.`,
          ...(focusClean
            ? [
                `Your assigned focus angle for this review: "${focusClean}".`,
                `Stay strictly on your assigned lane as "${persona.name} (${persona.role})" and deliver 1 independent, concise, actionable review (key judgment / risks or blind spots / concrete recommendations)${otherNames.length > 0 ? ` without duplicating what ${otherNames.join(", ")} cover` : ""}.`,
              ]
            : [
                `Respond strictly from your persona's expertise as "${persona.name} (${persona.role})", drawing on your own context memory and the shared group SOP anchor. Deliver 1 independent, concise, actionable review (key judgment / risks or blind spots / concrete recommendations).`,
              ]),
          "Rule: Do not greet or cross-question other members; stop after your independent review. Reply concisely in English (matching the user's language).",
        ].join("\n");

    return {
      ...baseCtx,
      systemPrompt: `${baseCtx.systemPrompt}\n${reviewInstruction}`,
    };
  }

  getActiveSegmentMeta(roomId: string) {
    const room = this.requireRoom(roomId);
    return { ...this.requireActiveSegment(room) };
  }

  loadSegmentMessages(roomId: string, segmentId: string): ChatMessage[] {
    return this.storage.loadSegmentMessages(roomId, segmentId);
  }

  setSegmentCarryoverBaton(
    roomId: string,
    segmentId: string,
    baton: string,
    source: "llm" | "local" = "llm",
  ): void {
    const trimmed = baton.trim();
    if (!trimmed) return;
    const room = this.storage.loadRoom(roomId);
    if (!room) return;
    const seg = room.segments.find((s) => s.segmentId === segmentId);
    if (!seg) return;
    seg.carryoverBaton = trimmed;
    seg.carryoverBatonSource = source;
    room.updatedAt = new Date().toISOString();
    this.storage.saveRoom(room);
  }

  setSegmentCliSessionId(
    roomId: string,
    segmentId: string,
    cliSessionId: string,
    personaSyncedAt?: string,
    cliSessionProvider?: string,
  ): void {
    const room = this.requireRoom(roomId);
    const seg = room.segments.find((s) => s.segmentId === segmentId);
    if (!seg) return;
    seg.cliSessionId = cliSessionId;
    if (cliSessionProvider) {
      seg.cliSessionProvider = cliSessionProvider;
    }
    if (personaSyncedAt) {
      seg.cliPersonaSyncedAt = personaSyncedAt;
    }
    room.updatedAt = new Date().toISOString();
    this.storage.saveRoom(room);
  }

  /**
   * Clears the bound CLI session UUID on a segment (defaults to active segment)
   * so the next turn cold-starts a clean session from the exact active window & SOP state.
   */
  clearSegmentCliSessionId(roomId: string, segmentId?: string): void {
    const room = this.storage.loadRoom(roomId);
    if (!room) return;
    const targetSegId = segmentId || room.activeSegmentId;
    const seg = room.segments.find((s) => s.segmentId === targetSegId);
    if (!seg) return;
    if (!seg.cliSessionId && !seg.cliSessionProvider && !seg.cliPersonaSyncedAt) return;
    seg.cliSessionId = undefined;
    seg.cliSessionProvider = undefined;
    seg.cliPersonaSyncedAt = undefined;
    room.updatedAt = new Date().toISOString();
    this.storage.saveRoom(room);
  }

  private reconcileRoomFromMessages(room: VirtualRoom, targetActiveSegmentId?: string): VirtualRoom {
    const remaining = this.storage.loadAllActiveMessages(room.id);
    const bySeg = new Map<string, ChatMessage[]>();
    for (const msg of remaining) {
      const list = bySeg.get(msg.segmentId);
      if (list) list.push(msg);
      else bySeg.set(msg.segmentId, [msg]);
    }

    if (targetActiveSegmentId) {
      const targetIdx = room.segments.findIndex((s) => s.segmentId === targetActiveSegmentId);
      if (targetIdx >= 0) {
        room.segments = room.segments.slice(0, targetIdx + 1);
        room.activeSegmentId = targetActiveSegmentId;
      }
    }

    if (room.segments.length === 0) {
      const now = new Date().toISOString();
      room.segments = [
        {
          segmentId: "seg_001",
          index: 1,
          messageCount: 0,
          estimatedTokens: 0,
          startedAt: now,
        },
      ];
      room.activeSegmentId = "seg_001";
    }

    for (const seg of room.segments) {
      const segMsgs = bySeg.get(seg.segmentId) || [];
      if (seg.messageCount !== segMsgs.length) seg.contextUsage = undefined;
      seg.messageCount = segMsgs.length;
      seg.estimatedTokens = segMsgs.reduce((acc, m) => acc + (m.estimatedTokens || 0), 0);
      if (seg.segmentId === room.activeSegmentId) {
        seg.closedAt = undefined;
        seg.rolloverReason = undefined;
        // Always reset CLI session after rollback/rewind so upstream AI context matches rewound history 100%
        seg.cliSessionId = undefined;
        seg.cliPersonaSyncedAt = undefined;
      }
    }

    const lastUserMsg = [...remaining].reverse().find((m) => m.role === "user");
    const lastVisibleMsg = [...remaining]
      .reverse()
      .find((m) => m.role === "user" || m.role === "assistant");
    room.latestTopicSummary = lastUserMsg ? buildTopicSummary(lastUserMsg.content, 30) : undefined;
    room.lastMessagePreview = lastVisibleMsg
      ? formatMessagePreview(lastVisibleMsg, room.kind === "group" || room.personas.length > 1) ||
        undefined
      : undefined;
    room.updatedAt = new Date().toISOString();
    this.storage.saveRoom(room);
    return room;
  }

  /**
   * Cleanly rolls back an aborted user turn when the user hit Stop before any assistant text was emitted.
   */
  rollbackAbortedUserTurn(
    roomId: string,
    userMessageId: string,
    prevRunState?: SopRunState,
  ): VirtualRoom | null {
    const room = this.storage.loadRoom(roomId);
    if (!room) return null;
    const savedRunState = prevRunState || this.lastPreTurnRunStateByRoom.get(roomId);
    this.lastPreTurnRunStateByRoom.delete(roomId);
    if (savedRunState) {
      room.runState = JSON.parse(JSON.stringify(savedRunState));
    }
    this.storage.softDeleteMessageById(roomId, userMessageId);
    return this.reconcileRoomFromMessages(room);
  }

  captureFilePreImage(
    roomId: string,
    rawPath: string,
    source: FileMutationSource,
    toolName?: string,
  ): FileMutationRecord | null {
    return captureFilePreImage(this.config.dataDir, roomId, rawPath, source, toolName);
  }

  createTouchedFileRecord(
    rawPath: string,
    source: FileMutationSource,
    toolName?: string,
  ): FileMutationRecord | null {
    const absPath = path.resolve(rawPath);
    if (shouldSkipRewindTracking(absPath, this.config.dataDir)) {
      return null;
    }
    return {
      path: absPath,
      action: "touched",
      source,
      toolName,
    };
  }

  /**
   * Computes a read-only preview of messages and touched files affected by rewinding
   * to `targetMessageId` (`before` includes targetMessage; `after` excludes it).
   */
  previewRewindToMessage(
    roomId: string,
    targetMessageId: string,
    mode: RewindMode = "after",
  ): RewindPreviewResult {
    this.requireRoom(roomId);
    const preview = this.storage.previewRewindMessages(roomId, targetMessageId, mode);
    if (!preview) {
      throw new Error(`目标消息不存在或已被撤销：${targetMessageId}`);
    }
    const plan = collapseFileMutationsForMessages(preview.messagesToRemove);
    return {
      roomId,
      targetMessageId,
      mode,
      removedCount: preview.messagesToRemove.length,
      files: plan.previewItems,
    };
  }

  /**
   * Rewinds a chat room back to any historical message checkpoint:
   * - `after`: keeps targetMessage and soft-deletes everything after it (e.g. "恢复到此轮继续聊")
   * - `before`: soft-deletes targetMessage and everything after it, returning its text/attachments to re-edit
   * Always clears the active segment's CLI session so the AI's context never retains "future" ghosts.
   * When `options.revertPaths` is provided, safely trashes newly created files and restores backed-up edits.
   */
  rewindRoomToMessage(
    roomId: string,
    targetMessageId: string,
    mode: RewindMode = "after",
    options?: { revertPaths?: string[]; trashDir?: string },
  ): RewindResult {
    const room = this.requireRoom(roomId);
    const prevSnapshot: VirtualRoom = JSON.parse(JSON.stringify(room));

    let fileRewind: RewindResult["fileRewind"] | undefined;
    if (options?.revertPaths && options.revertPaths.length > 0) {
      const preview = this.storage.previewRewindMessages(roomId, targetMessageId, mode);
      if (!preview) {
        throw new Error(`目标消息不存在或已被撤销：${targetMessageId}`);
      }
      const plan = collapseFileMutationsForMessages(preview.messagesToRemove);
      fileRewind = applyFileRewind(
        this.config.dataDir,
        roomId,
        plan,
        options.revertPaths,
        options.trashDir ? { trashDir: options.trashDir } : undefined,
      );
    }

    const res = this.storage.rewindMessages(roomId, targetMessageId, mode, prevSnapshot);
    if (!res) {
      throw new Error(`目标消息不存在或已被撤销：${targetMessageId}`);
    }

    const updatedRoom = this.reconcileRoomFromMessages(room, res.targetMessage.segmentId);

    return {
      rewindId: res.rewindId,
      roomId,
      targetMessageId,
      mode,
      removedCount: res.removedIds.length,
      activeSegmentId: updatedRoom.activeSegmentId,
      restoredInputText:
        mode === "before" && res.targetMessage.role === "user" ? res.targetMessage.content : undefined,
      restoredAttachments:
        mode === "before" && res.targetMessage.role === "user"
          ? res.targetMessage.attachments
          : undefined,
      ...(fileRewind ? { fileRewind } : {}),
      room: updatedRoom,
    };
  }

  /**
   * Undoes a recent rewind operation, restoring all soft-deleted messages & room metadata.
   */
  undoLastRewind(roomId: string, rewindId?: string): UndoRewindResult {
    this.requireRoom(roomId);
    const res = this.storage.undoRewind(roomId, rewindId);
    if (!res) {
      throw new Error("没有可撤销的回溯记录");
    }

    const restoredRoom = res.prevRoom;
    // Clear CLI session so next turn re-aligns cleanly with the restored transcript
    const activeSeg = restoredRoom.segments.find((s) => s.segmentId === restoredRoom.activeSegmentId);
    if (activeSeg) {
      activeSeg.cliSessionId = undefined;
      activeSeg.cliPersonaSyncedAt = undefined;
    }
    restoredRoom.updatedAt = new Date().toISOString();
    this.storage.saveRoom(restoredRoom);

    return {
      rewindId: res.rewindId,
      roomId,
      restoredCount: res.restoredCount,
      room: restoredRoom,
    };
  }

  /**
   * Open or create an independent 1-on-1 direct chat for a persona (WeChat profile "Send Message" action).
   * - Default (`observeOnly = false`): surfaces the direct room to the outer list without removing the persona from any group.
   * - `observeOnly = true` (peeking into a group member from Task Mindmap / group panel): opens their direct room
   *   for inspection WITHOUT promoting it to the outer Chat Sidebar or detaching it from `groupRoomId`.
   */
  openDirectChatForPersona(
    personaId: string,
    options?: { observeOnly?: boolean; groupRoomId?: string; preferredLlm?: VirtualRoom["preferredLlm"] },
  ): { room: VirtualRoom; rooms: VirtualRoom[] } {
    if (options?.observeOnly) {
      const targetGroupId = options.groupRoomId;
      const room = this.ensureDirectRoomForPersona(personaId, targetGroupId, {
        repackIfUnsetOnly: true,
        skipRepack: !targetGroupId,
        preferredLlm: options.preferredLlm,
      });
      let dirty = false;
      let unarchived = false;
      if (room.archived) {
        room.archived = false;
        room.archivedAt = undefined;
        dirty = true;
        unarchived = true;
      }
      if (
        targetGroupId &&
        !room.userInitiatedDirect &&
        !this.isSupervisorDirectRoom(room) &&
        room.parentGroupId !== targetGroupId
      ) {
        room.parentGroupId = targetGroupId;
        dirty = true;
      }
      if (dirty) {
        if (unarchived) {
          room.updatedAt = new Date().toISOString();
        }
        this.storage.saveRoom(room);
      }
      return { room, rooms: this.storage.listRooms() };
    }

    const room = this.ensureDirectRoomForPersona(personaId, undefined, {
      skipRepack: true,
      preferredLlm: options?.preferredLlm,
    });
    let dirty = false;
    let unarchived = false;
    if (room.archived) {
      room.archived = false;
      room.archivedAt = undefined;
      dirty = true;
      unarchived = true;
    }
    if (room.parentGroupId) {
      // Surface direct chat cleanly to outer list so user can message them 1-on-1 like WeChat
      room.parentGroupId = undefined;
      dirty = true;
    }
    if (!room.userInitiatedDirect) {
      room.userInitiatedDirect = true;
      dirty = true;
    }
    if (dirty) {
      if (unarchived) {
        room.updatedAt = new Date().toISOString();
      }
      this.storage.saveRoom(room);
    }
    return { room, rooms: this.storage.listRooms() };
  }

  /**
   * Resolves a single explicit `@Persona` or `@ShortName` sticky speaker switch inside a group room
   * (longest token first, ignoring broadcast tokens `@所有人` / `@全体` / `@all`).
   *
   * When the message mentions 2+ distinct targets (`@A @B ...`) or only external partners,
   * returns `null` so the turn behaves as a one-shot context injection without overwriting the
   * group's sticky `activePersonaId`.
   */
  resolvePersonaMentionInGroup(room: VirtualRoom, userText: string): Persona | null {
    if (!userText || !userText.includes("@") || room.personas.length === 0) return null;
    const reserved = new Set(["所有人", "全体", "all"]);
    const tokenPairs: Array<{
      token: string;
      tokenLower: string;
      targetKey: string;
      groupMember?: Persona;
    }> = [];

    for (const p of room.personas) {
      const full = (p.name || "").trim();
      if (!full) continue;
      const short = (full.split(/\s*[·•・|\-—/]\s*/)[0] || full).trim();
      for (const tok of new Set([full, short])) {
        if (!tok || reserved.has(tok.toLowerCase())) continue;
        tokenPairs.push({
          token: tok,
          tokenLower: tok.toLowerCase(),
          targetKey: `member:${p.id}`,
          groupMember: p,
        });
      }
    }

    const memberIdSet = new Set(room.personas.map((p) => p.id));
    for (const r of this.storage.listRooms()) {
      if (r.archived || r.deletedAt || r.id === room.id) continue;
      if (r.kind === "group") {
        const gName = (r.name || "").trim();
        if (!gName) continue;
        const gShort = (gName.split(/\s*[·•・|\-—/]\s*/)[0] || gName).trim();
        for (const tok of new Set([gName, gShort])) {
          if (!tok || reserved.has(tok.toLowerCase())) continue;
          tokenPairs.push({
            token: tok,
            tokenLower: tok.toLowerCase(),
            targetKey: `group:${r.id}`,
          });
        }
        continue;
      }
      if (r.kind !== "direct") continue;
      if (isWorkflowSubRoom(r)) continue;
      if (r.parentGroupId && !r.userInitiatedDirect) continue;
      const primary = r.personas.find((p) => p.id === r.primaryPersonaId) || r.personas[0];
      if (!primary || memberIdSet.has(primary.id)) continue;
      if (primary.profileInitialized === false || primary.name === "新搭档" || primary.name === "New Partner") {
        continue;
      }
      const full = (primary.name || "").trim();
      const short = (full.split(/\s*[·•・|\-—/]\s*/)[0] || full).trim();
      for (const tok of new Set([full, short])) {
        if (!tok || reserved.has(tok.toLowerCase())) continue;
        tokenPairs.push({
          token: tok,
          tokenLower: tok.toLowerCase(),
          targetKey: `member:${primary.id}`,
        });
      }
    }

    tokenPairs.sort((a, b) => b.token.length - a.token.length);

    const matchedTargets = new Map<string, Persona | undefined>();
    const atRegex = /(?:^|(?<=[\s，。！？,.;:：()（）【】\[\]「」]))@([^\n@]{1,40})/g;
    let m: RegExpExecArray | null;
    while ((m = atRegex.exec(userText)) !== null) {
      const afterAt = (m[1] || "").trim();
      if (!afterAt) continue;
      const afterLower = afterAt.toLowerCase();
      const firstWord = afterLower.split(/[\s，。！？,.;:：]/)[0] || "";
      if (reserved.has(firstWord)) continue;

      for (const pair of tokenPairs) {
        if (afterLower.startsWith(pair.tokenLower)) {
          const isAsciiToken = /^[a-z0-9._-]+$/i.test(pair.token);
          const nextChar = afterAt.slice(pair.token.length, pair.token.length + 1);
          if (isAsciiToken && nextChar && /[a-z0-9_]/i.test(nextChar)) {
            continue;
          }
          if (!matchedTargets.has(pair.targetKey)) {
            matchedTargets.set(pair.targetKey, pair.groupMember);
          }
          break;
        }
      }
    }

    if (matchedTargets.size !== 1) {
      return null;
    }
    const onlyTarget = Array.from(matchedTargets.values())[0];
    return onlyTarget || null;
  }

  /**
   * Append a structured chat message directly into a room timeline (e.g. preserving the user's
   * original request when auto-creating a squad group, or mirroring a specialist's group reply
   * under their own persona identity without triggering a duplicate LLM turn).
   */
  recordRoomMessage(
    roomId: string,
    payload: {
      role: "user" | "assistant" | "system";
      content: string;
      personaId?: string;
      attachments?: ChatAttachment[];
      activePersonaId?: string;
      latestTopicSummary?: string;
      meta?: Record<string, unknown>;
    },
  ): { message: ChatMessage; room: VirtualRoom } {
    const room = this.requireRoom(roomId);
    const trimmed = String(payload.content || "").trim();
    const attachments =
      payload.attachments && payload.attachments.length > 0 ? payload.attachments : undefined;
    if (!trimmed && !attachments) {
      throw new Error("Message content is required");
    }
    const nowMs = Math.max(Date.now(), (room.clearedTs ?? 0) + 1);
    const now = new Date(nowMs).toISOString();
    const persona =
      payload.role === "assistant"
        ? (payload.personaId
            ? room.personas.find((p) => p.id === payload.personaId) ||
              this.storage.loadPersonas().find((p) => p.id === payload.personaId)
            : undefined) ||
          room.personas.find((p) => p.id === room.activePersonaId) ||
          room.personas[0]
        : undefined;

    const tokens = estimateTokens(trimmed);
    const msg: ChatMessage = {
      id: makeId("msg"),
      segmentId: room.activeSegmentId,
      role: payload.role,
      personaId: persona?.id,
      personaName: persona?.name,
      personaAvatar: persona?.avatar,
      content: trimmed,
      ...(attachments ? { attachments } : {}),
      createdAt: now,
      estimatedTokens: tokens,
      meta: {
        kind: "normal",
        ...(payload.meta || {}),
      },
    };

    if (room.archived) {
      room.archived = false;
      room.archivedAt = undefined;
    }

    this.storage.appendMessage(roomId, msg);
    const activeSeg = this.requireActiveSegment(room);
    activeSeg.messageCount += 1;
    activeSeg.estimatedTokens += tokens;
    if (payload.role !== "system") {
      room.lastMessagePreview =
        formatMessagePreview(msg, room.kind === "group" || room.personas.length > 1) ||
        room.lastMessagePreview;
    }
    if (payload.activePersonaId && room.personas.some((p) => p.id === payload.activePersonaId)) {
      room.activePersonaId = payload.activePersonaId;
    }
    if (payload.latestTopicSummary?.trim()) {
      room.latestTopicSummary = payload.latestTopicSummary.trim();
    }
    room.updatedAt = now;
    this.storage.saveRoom(room);
    return { message: msg, room };
  }

  getConfig(): KernelConfig {
    return { ...this.config };
  }

  saveSquadRun(record: SquadDispatchRunRecord): void {
    this.storage.saveSquadRun(record);
  }

  loadSquadRun(key: string): SquadDispatchRunRecord | null {
    return this.storage.loadSquadRun(key);
  }

  listSquadRuns(limit = 50): SquadDispatchRunRecord[] {
    return this.storage.listSquadRuns(limit);
  }

  upsertInflightTurn(record: InflightTurnRecord): void {
    this.storage.upsertInflightTurn(record);
  }

  deleteInflightTurn(roomId: string): void {
    this.storage.deleteInflightTurn(roomId);
  }

  listInflightTurns(): InflightTurnRecord[] {
    return this.storage.listInflightTurns();
  }

  findLatestSquadRunForRoom(roomId: string): SquadDispatchRunRecord | null {
    return this.storage.findLatestSquadRunForRoom(roomId);
  }

  // ==================== Scheduled Tasks (Timers & Cron) ====================

  onScheduledTasksChanged(listener: () => void): () => void {
    this.scheduleChangeListeners.add(listener);
    return () => {
      this.scheduleChangeListeners.delete(listener);
    };
  }

  private emitScheduleChanged(): void {
    for (const listener of this.scheduleChangeListeners) {
      try {
        listener();
      } catch {
        // isolate listener errors
      }
    }
  }

  listScheduledTasks(filter?: { roomId?: string; status?: ScheduledTaskStatus }): ScheduledTask[] {
    return this.storage.listScheduledTasks(filter);
  }

  getScheduledTask(id: string): ScheduledTask | null {
    return this.storage.loadScheduledTask(id);
  }

  listDueScheduledTasks(nowMs = Date.now()): ScheduledTask[] {
    return this.storage.listDueScheduledTasks(nowMs);
  }

  private resolveSchedulePersona(
    room: Pick<VirtualRoom, "name" | "personas" | "primaryPersonaId" | "activePersonaId"> & {
      kind?: VirtualRoom["kind"];
    },
    requestedPersonaId?: string,
    fallbackName?: string,
    fallbackAvatar?: string,
  ): { personaId?: string; personaName?: string; personaAvatar?: string } {
    const trimmedId = requestedPersonaId?.trim() || undefined;
    const inRoomMatch = trimmedId ? room.personas.find((p) => p.id === trimmedId) : undefined;
    // Never cross-bind a foreign persona onto a direct room (prevents pointer drift when another room schedules for it).
    const allPersonas =
      trimmedId && !inRoomMatch && room.kind !== "direct" ? this.storage.loadPersonas() : [];
    const matched =
      inRoomMatch ||
      (trimmedId && room.kind !== "direct"
        ? allPersonas.find((p) => p.id === trimmedId)
        : undefined) ||
      room.personas.find((p) => p.id === room.primaryPersonaId) ||
      room.personas.find((p) => p.id === room.activePersonaId) ||
      room.personas[0];
    if (matched) {
      return {
        personaId: matched.id,
        personaName: matched.name,
        personaAvatar: matched.avatar,
      };
    }
    return {
      personaId: trimmedId,
      personaName: fallbackName?.trim() || room.name,
      personaAvatar: fallbackAvatar?.trim() || undefined,
    };
  }

  /**
   * Single source of truth for whether a scheduled task's target room & persona are still alive.
   * Archived (cleaned) rooms, deleted rooms, deleted personas, or removed group members fail this check.
   */
  validateScheduledTaskTarget(
    roomId: string,
    personaId?: string,
  ): { ok: boolean; reason?: string } {
    const room = this.storage.loadRoom(roomId);
    if (!room || room.deletedAt) {
      return { ok: false, reason: "原会话已删除" };
    }
    if (room.archived) {
      return { ok: false, reason: "原会话已清理归档" };
    }
    if (personaId) {
      const persona = this.getPersona(personaId);
      if (!persona) {
        return { ok: false, reason: "原搭档已删除" };
      }
      if (room.kind === "group" && !room.personas.some((p) => p.id === personaId)) {
        return { ok: false, reason: "原搭档已不在该群聊内" };
      }
    }
    return { ok: true };
  }

  private normalizeSelfCheckMeta(
    raw: ScheduledTaskSelfCheckMeta | undefined,
    fallbackNowIso: string,
  ): ScheduledTaskSelfCheckMeta | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const pid =
      typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0
        ? raw.pid
        : undefined;
    const logPath =
      typeof raw.logPath === "string" && raw.logPath.trim()
        ? raw.logPath.trim().slice(0, 500)
        : undefined;
    const attempt =
      typeof raw.attempt === "number" && Number.isFinite(raw.attempt) && raw.attempt >= 1
        ? Math.min(48, Math.round(raw.attempt))
        : 1;
    const maxAttempts =
      typeof raw.maxAttempts === "number" && Number.isFinite(raw.maxAttempts) && raw.maxAttempts >= 1
        ? Math.min(48, Math.max(attempt, Math.round(raw.maxAttempts)))
        : 24;
    const estimatedSeconds =
      typeof raw.estimatedSeconds === "number" &&
      Number.isFinite(raw.estimatedSeconds) &&
      raw.estimatedSeconds > 0
        ? Math.round(raw.estimatedSeconds)
        : undefined;
    const jobStartedAt =
      typeof raw.jobStartedAt === "string" && Number.isFinite(Date.parse(raw.jobStartedAt))
        ? raw.jobStartedAt
        : fallbackNowIso;
    const waitForResource =
      raw.waitForResource === "heavy" || raw.waitForResource === "scan"
        ? raw.waitForResource
        : undefined;
    const recoveryKind =
      raw.recoveryKind === "resource_defer" ||
      raw.recoveryKind === "transient_network" ||
      raw.recoveryKind === "timeout_stall" ||
      raw.recoveryKind === "mid_task_drop" ||
      raw.recoveryKind === "unexpected_error"
        ? raw.recoveryKind
        : undefined;
    const originObjective =
      typeof raw.originObjective === "string" && raw.originObjective.trim()
        ? raw.originObjective.trim().slice(0, 260)
        : undefined;
    const lastFailureReason =
      typeof raw.lastFailureReason === "string" && raw.lastFailureReason.trim()
        ? raw.lastFailureReason.trim().slice(0, 260)
        : undefined;
    return {
      ...(pid !== undefined ? { pid } : {}),
      ...(logPath !== undefined ? { logPath } : {}),
      attempt,
      maxAttempts,
      jobStartedAt,
      ...(estimatedSeconds !== undefined ? { estimatedSeconds } : {}),
      ...(waitForResource ? { waitForResource } : {}),
      ...(recoveryKind ? { recoveryKind } : {}),
      ...(originObjective ? { originObjective } : {}),
      ...(lastFailureReason ? { lastFailureReason } : {}),
    };
  }

  createScheduledTask(input: CreateScheduledTaskInput): ScheduledTask {
    const room = this.requireRoom(input.roomId);
    if (room.deletedAt || room.archived) {
      throw new Error("目标会话已清理归档或删除，无法创建定时任务");
    }
    const prompt = String(input.prompt || "").trim();
    if (!prompt) {
      throw new Error("Scheduled task prompt is required");
    }
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const resolved = resolveNormalizedScheduleInput(input, input.kind, nowMs);
    const cleanTitle =
      String(input.title || "").trim() ||
      (prompt.length > 36 ? `${prompt.slice(0, 36).trim()}…` : prompt);
    const maxRuns =
      typeof input.maxRuns === "number" && Number.isFinite(input.maxRuns) && input.maxRuns > 0
        ? Math.round(input.maxRuns)
        : null;
    const purpose: ScheduledTaskPurpose =
      input.purpose === "self_check" ? "self_check" : "user_task";
    const mode = purpose === "self_check" ? "execute" : input.mode === "notify" ? "notify" : "execute";
    const selfCheckMeta =
      purpose === "self_check"
        ? this.normalizeSelfCheckMeta(input.selfCheckMeta, now)
        : undefined;
    const owner = this.resolveSchedulePersona(
      room,
      input.personaId,
      input.personaName,
      input.personaAvatar,
    );

    if (purpose === "self_check") {
      // Deduplicate/supersede any stale active self_check for the same background job in this room
      const activeInRoom = this.storage.listScheduledTasks({ roomId: room.id, status: "active" });
      for (const prev of activeInRoom) {
        if (prev.purpose !== "self_check") continue;
        const samePid =
          selfCheckMeta?.pid !== undefined && prev.selfCheckMeta?.pid === selfCheckMeta.pid;
        const sameLog =
          selfCheckMeta?.logPath !== undefined &&
          prev.selfCheckMeta?.logPath === selfCheckMeta.logPath;
        const sameResourceWait =
          selfCheckMeta?.waitForResource !== undefined &&
          prev.selfCheckMeta?.waitForResource === selfCheckMeta.waitForResource;
        const sameRecoveryChain =
          selfCheckMeta?.recoveryKind !== undefined &&
          prev.selfCheckMeta?.recoveryKind !== undefined;
        const noAnchorMatch =
          selfCheckMeta?.pid === undefined &&
          selfCheckMeta?.logPath === undefined &&
          selfCheckMeta?.waitForResource === undefined &&
          selfCheckMeta?.recoveryKind === undefined &&
          prev.title === cleanTitle;
        if (samePid || sameLog || sameResourceWait || sameRecoveryChain || noAnchorMatch) {
          this.storage.deleteScheduledTask(prev.id);
        }
      }
    }

    const task: ScheduledTask = {
      id: makeId("sched"),
      title: cleanTitle,
      mode,
      purpose,
      ...(selfCheckMeta ? { selfCheckMeta } : {}),
      roomId: room.id,
      roomName: room.name,
      personaId: owner.personaId,
      personaName: owner.personaName,
      personaAvatar: owner.personaAvatar,
      prompt,
      kind: input.kind,
      runAt: resolved.runAt,
      intervalSeconds: resolved.intervalSeconds,
      cronExpr: resolved.cronExpr,
      status: "active",
      maxRuns,
      runCount: 0,
      nextRunAt: resolved.nextRunAt,
      lastRunAt: null,
      createdBy: input.createdBy === "ai" || purpose === "self_check" ? "ai" : "user",
      ...(input.fixedRoute ? { fixedRoute: true } : {}),
      ...(input.fromRoomId ? { fromRoomId: input.fromRoomId } : {}),
      ...(input.fromPersonaName ? { fromPersonaName: input.fromPersonaName } : {}),
      ...(Array.isArray(input.routeChain) && input.routeChain.length > 0
        ? { routeChain: [...input.routeChain] }
        : {}),
      ...(typeof input.routeHop === "number" && Number.isFinite(input.routeHop)
        ? { routeHop: input.routeHop }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.storage.saveScheduledTask(task);
    this.emitScheduleChanged();
    return task;
  }

  updateScheduledTask(id: string, patch: UpdateScheduledTaskPatch): ScheduledTask {
    const existing = this.storage.loadScheduledTask(id);
    if (!existing) {
      throw new Error(`Scheduled task not found: ${id}`);
    }
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const nextRoomId = patch.roomId?.trim() || existing.roomId;
    const requestedNewRoom = Boolean(patch.roomId?.trim() && nextRoomId !== existing.roomId);
    const room = requestedNewRoom
      ? this.requireRoom(nextRoomId)
      : this.storage.loadRoom(nextRoomId, true) || {
          id: existing.roomId,
          name: existing.roomName,
          personas: [],
          primaryPersonaId: existing.personaId,
          activePersonaId: existing.personaId || "",
        };
    const nextKind = patch.kind || existing.kind;

    const scheduleChanged =
      patch.kind !== undefined ||
      patch.runAt !== undefined ||
      patch.delaySeconds !== undefined ||
      patch.intervalSeconds !== undefined ||
      patch.cronExpr !== undefined;

    let nextRunAt = existing.nextRunAt;
    let runAt = existing.runAt;
    let intervalSeconds = existing.intervalSeconds;
    let cronExpr = existing.cronExpr;

    if (scheduleChanged || (patch.status === "active" && existing.status !== "active" && !existing.nextRunAt)) {
      const resolved = resolveNormalizedScheduleInput(
        {
          kind: nextKind,
          runAt: patch.runAt ?? existing.runAt,
          delaySeconds: patch.delaySeconds,
          intervalSeconds: patch.intervalSeconds ?? existing.intervalSeconds,
          cronExpr: patch.cronExpr ?? existing.cronExpr,
        },
        nextKind,
        nowMs,
      );
      nextRunAt = resolved.nextRunAt;
      runAt = resolved.runAt;
      intervalSeconds = resolved.intervalSeconds;
      cronExpr = resolved.cronExpr;
    } else if (patch.status === "active" && existing.status === "paused") {
      // If resuming an interval/cron task whose previous nextRunAt already passed, recompute cleanly
      const prevNextMs = existing.nextRunAt ? Date.parse(existing.nextRunAt) : 0;
      if (existing.kind !== "once" && (!prevNextMs || prevNextMs <= nowMs)) {
        const resolved = resolveNormalizedScheduleInput(
          {
            kind: nextKind,
            intervalSeconds: existing.intervalSeconds,
            cronExpr: existing.cronExpr,
          },
          nextKind,
          nowMs,
        );
        nextRunAt = resolved.nextRunAt;
      }
    }

    const nextStatus =
      patch.status ??
      (scheduleChanged && (existing.status === "completed" || existing.status === "error")
        ? "active"
        : existing.status);

    if (nextStatus === "active") {
      const targetCheck = this.validateScheduledTaskTarget(
        nextRoomId,
        patch.personaId !== undefined ? patch.personaId : existing.personaId,
      );
      if (!targetCheck.ok) {
        throw new Error(`${targetCheck.reason || "目标会话已失效"}，无法启用定时任务`);
      }
    }

    const owner =
      patch.personaId !== undefined || patch.roomId !== undefined
        ? this.resolveSchedulePersona(
            room,
            patch.personaId !== undefined ? patch.personaId : existing.personaId,
            patch.personaName ?? existing.personaName,
            patch.personaAvatar ?? existing.personaAvatar,
          )
        : {
            personaId: existing.personaId,
            personaName: patch.personaName ?? existing.personaName,
            personaAvatar: patch.personaAvatar ?? existing.personaAvatar,
          };

    const nextPurpose: ScheduledTaskPurpose =
      patch.purpose === "self_check" || patch.purpose === "user_task"
        ? patch.purpose
        : existing.purpose === "self_check"
          ? "self_check"
          : "user_task";
    const nextSelfCheckMeta =
      nextPurpose === "self_check"
        ? this.normalizeSelfCheckMeta(
            patch.selfCheckMeta
              ? { ...(existing.selfCheckMeta || {}), ...patch.selfCheckMeta }
              : existing.selfCheckMeta,
            existing.createdAt,
          )
        : undefined;

    const clearingFixedRoute = patch.fixedRoute === false;
    const updated: ScheduledTask = {
      ...existing,
      title: patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
      mode:
        nextPurpose === "self_check"
          ? "execute"
          : patch.mode === "notify" || patch.mode === "execute"
            ? patch.mode
            : existing.mode === "notify"
              ? "notify"
              : "execute",
      purpose: nextPurpose,
      ...(nextSelfCheckMeta ? { selfCheckMeta: nextSelfCheckMeta } : { selfCheckMeta: undefined }),
      roomId: room.id,
      roomName: room.name,
      personaId: owner.personaId,
      personaName: owner.personaName,
      personaAvatar: owner.personaAvatar,
      prompt: patch.prompt !== undefined ? patch.prompt.trim() || existing.prompt : existing.prompt,
      kind: nextKind,
      runAt,
      intervalSeconds,
      cronExpr,
      status: nextStatus,
      maxRuns:
        patch.maxRuns !== undefined
          ? patch.maxRuns && patch.maxRuns > 0
            ? Math.round(patch.maxRuns)
            : null
          : existing.maxRuns,
      viewedAt:
        patch.viewed === true
          ? now
          : patch.viewed === false
            ? null
            : patch.viewedAt !== undefined
              ? patch.viewedAt
              : scheduleChanged || (patch.status === "active" && existing.status !== "active")
                ? null
                : existing.viewedAt,
      nextRunAt: nextStatus === "completed" ? null : nextRunAt,
      fixedRoute: clearingFixedRoute
        ? undefined
        : patch.fixedRoute !== undefined
          ? patch.fixedRoute
          : existing.fixedRoute,
      fromRoomId:
        patch.fromRoomId !== undefined
          ? patch.fromRoomId
          : clearingFixedRoute
            ? undefined
            : existing.fromRoomId,
      fromPersonaName:
        patch.fromPersonaName !== undefined
          ? patch.fromPersonaName
          : clearingFixedRoute
            ? undefined
            : existing.fromPersonaName,
      routeChain:
        patch.routeChain !== undefined
          ? [...patch.routeChain]
          : clearingFixedRoute
            ? undefined
            : existing.routeChain
              ? [...existing.routeChain]
              : undefined,
      routeHop:
        patch.routeHop !== undefined
          ? patch.routeHop
          : clearingFixedRoute
            ? undefined
            : existing.routeHop,
      updatedAt: now,
    };
    this.storage.saveScheduledTask(updated);
    this.emitScheduleChanged();
    return updated;
  }

  recordScheduledTaskRun(
    id: string,
    outcome: {
      status: "ok" | "error" | "skipped";
      preview?: string;
      error?: string;
      executedAtMs?: number;
      isManualRun?: boolean;
      fatal?: boolean;
    },
  ): ScheduledTask | null {
    const existing = this.storage.loadScheduledTask(id);
    if (!existing) return null;
    const executedAtMs = outcome.executedAtMs ?? Date.now();
    const executedIso = new Date(executedAtMs).toISOString();

    let nextStatus = existing.status;
    let nextRunAt = existing.nextRunAt;
    let runCount = existing.runCount;

    if (outcome.status === "error") {
      runCount = existing.runCount + 1;
      if (existing.kind === "once" || outcome.fatal) {
        nextStatus = "error";
        nextRunAt = null;
      } else {
        const adv = computeNextRunAfterExecution(existing, executedAtMs);
        if (existing.status === "paused" && outcome.isManualRun) {
          nextStatus = "paused";
        } else {
          nextStatus = adv.nextStatus;
        }
        nextRunAt = adv.nextRunAt;
      }
    } else if (outcome.status !== "skipped") {
      const adv = computeNextRunAfterExecution(existing, executedAtMs);
      runCount = existing.runCount + 1;
      // Manual "Run Now" on a paused task shouldn't unexpectedly un-pause recurring schedules
      if (existing.status === "paused" && outcome.isManualRun && existing.kind !== "once") {
        nextStatus = "paused";
      } else {
        nextStatus = adv.nextStatus;
        nextRunAt = adv.nextRunAt;
      }
    }

    const updated: ScheduledTask = {
      ...existing,
      runCount,
      status: nextStatus,
      nextRunAt,
      lastRunAt: executedIso,
      lastRunStatus: outcome.status,
      lastResultPreview: outcome.preview !== undefined ? outcome.preview : existing.lastResultPreview,
      lastError: outcome.status === "error" ? outcome.error : undefined,
      viewedAt: outcome.status !== "skipped" ? null : existing.viewedAt,
      updatedAt: executedIso,
    };
    const isProgrammaticWait = isProgrammaticWaitTask(existing);
    if (isProgrammaticWait && (nextStatus === "completed" || outcome.fatal)) {
      // Auto-clean programmatic AI continuity waits / self-checks once finished or orphaned
      this.storage.deleteScheduledTask(id);
    } else {
      // Keep independent/long-term completed & failed tasks visible in SQLite/UI until manually deleted
      this.storage.saveScheduledTask(updated);
    }
    this.emitScheduleChanged();
    return updated;
  }

  purgeScheduledTasksForRoom(roomId: string): number {
    const tasks = this.storage.listScheduledTasks({ roomId });
    if (tasks.length === 0) return 0;
    let removed = 0;
    for (const task of tasks) {
      if (this.storage.deleteScheduledTask(task.id)) {
        removed += 1;
      }
    }
    if (removed > 0) {
      this.emitScheduleChanged();
    }
    return removed;
  }

  purgeScheduledTasksForPersona(personaId: string): number {
    const tasks = this.storage.listScheduledTasks();
    let removed = 0;
    for (const task of tasks) {
      if (task.personaId === personaId) {
        if (this.storage.deleteScheduledTask(task.id)) {
          removed += 1;
        }
      }
    }
    if (removed > 0) {
      this.emitScheduleChanged();
    }
    return removed;
  }

  /**
   * Startup / maintenance sweep: physically removes any scheduled tasks whose target room
   * is deleted/archived or whose bound persona is deleted/removed from the group.
   * Also repairs legacy cross-bound personaId pointers on live direct rooms.
   */
  purgeOrphanedScheduledTasks(): { removed: number; repaired: number } {
    const tasks = this.storage.listScheduledTasks();
    let removed = 0;
    let repaired = 0;
    for (const task of tasks) {
      const check = this.validateScheduledTaskTarget(task.roomId, task.personaId);
      if (!check.ok) {
        if (this.storage.deleteScheduledTask(task.id)) {
          removed += 1;
        }
        continue;
      }
      // Repair legacy direct-room tasks where another room's personaId was mis-bound
      const room = this.storage.loadRoom(task.roomId);
      if (
        room &&
        room.kind === "direct" &&
        room.primaryPersonaId &&
        task.personaId &&
        task.personaId !== room.primaryPersonaId
      ) {
        const owner = this.resolveSchedulePersona(room, room.primaryPersonaId);
        this.storage.saveScheduledTask({
          ...task,
          personaId: owner.personaId,
          personaName: owner.personaName,
          personaAvatar: owner.personaAvatar,
          updatedAt: new Date().toISOString(),
        });
        repaired += 1;
      }
    }
    if (removed > 0 || repaired > 0) {
      this.emitScheduleChanged();
    }
    return { removed, repaired };
  }

  markRoomScheduledTasksOrphaned(roomId: string, _errorMessage?: string): number {
    return this.purgeScheduledTasksForRoom(roomId);
  }

  purgeCompletedScheduledTasks(): number {
    const removed = this.storage.purgeCompletedScheduledTasks();
    if (removed > 0) {
      this.emitScheduleChanged();
    }
    return removed;
  }

  clearCompletedScheduledTasks(mode?: "notify" | "execute"): number {
    const removed = this.storage.clearCompletedScheduledTasks(mode);
    if (removed > 0) {
      this.emitScheduleChanged();
    }
    return removed;
  }

  deleteScheduledTask(id: string): boolean {
    const deleted = this.storage.deleteScheduledTask(id);
    if (deleted) {
      this.emitScheduleChanged();
    }
    return deleted;
  }

  dispose(): void {
    this.upstream.dispose();
    this.storage.close();
  }

  private requireRoom(roomId: string): VirtualRoom {
    const room = this.storage.loadRoom(roomId);
    if (!room) throw new Error(`VirtualRoom not found: ${roomId}`);
    return room;
  }

  private requireActiveSegment(room: VirtualRoom) {
    const seg = room.segments.find((s) => s.segmentId === room.activeSegmentId);
    if (!seg) throw new Error(`Active segment not found: ${room.activeSegmentId}`);
    return seg;
  }
}
