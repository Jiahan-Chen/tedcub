import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import dotenv from "dotenv";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import {
  aggregateTokenOptimizationSummary,
  buildModelTokenKey,
  isThinkingEffort,
  splitAgyModel,
  type ThinkingEffort,
  computeGeneralizedEoqPrediction,
  normalizeAppLocale,
  resolveEffectiveSoftTokenLimit,
  SopKernel,
  summarizeModelTraceTelemetry,
  TOKEN_LIMIT_PRESETS,
  type ChatAttachment,
  type TrailSign,
  type VirtualRoom,
  type WorkflowGateChoice,
  type WorkflowGateDecidedBy,
  type WorkflowModelCandidate,
  type WorkflowStageId,
} from "@chat-sop/sop-kernel";
import {
  normalizeWorkspaceGovernance,
  type ApprovalDecision,
  type HarnessAuthPolicy,
  type PermissionProfilePreset,
} from "@chat-sop/harness-auth";
import {
  ChatSopEngine,
  CoreCapabilitiesManager,
  countDispatchesToday,
  detectInstalledExternalClis,
  disposeIdleAgyAcpDaemons,
  getPiCapabilitiesSnapshot,
  handleTedcubMcpRequestAsync,
  hasDispatchDailyOverrideToday,
  IosSimulatorPluginManager,
  isManagerRoom,
  processGuard,
  resourceGate,
  stopAllManagedServicesSync,
  type CoreCapabilityId,
  type EngineMode,
} from "@chat-sop/harness-pi";
import { isExternalCliMode, type ProviderModuleConfig } from "@chat-sop/provider-plugins";
import { LlmCatalog } from "./llm-catalog.js";
import { QuotaMonitor, QuotaResetError } from "./quota-monitor.js";
import { buildContextTelemetry } from "./context-telemetry.js";
import { ActiveTurnHub, type ActiveTurnRun } from "./active-turns.js";
import {
  createInflightTurnHooks,
  reconcileInterruptedTurns,
} from "./inflight-recovery.js";
import { createWorkspaceHost } from "./workspace-host.js";
import { SchedulerRunner } from "./scheduler-runner.js";
import { SleepGuard, type GlobalSleepGuardMode } from "./sleep-guard.js";
import { SquadPipelineRunner } from "./squad-runner.js";
import { WorkflowRunner } from "./workflow-runner.js";
import {
  extractClientKeyForRateLimit,
  isAllowedLocalOrLanOrigin,
  isDirectLoopbackRequest,
  LAN_SESSION_COOKIE_NAME,
  LanAccessManager,
  LanListenerManager,
  LanLoginRateLimiter,
  normalizeCustomRemoteUrl,
} from "./lan-access.js";
import { StaticCompressionCache } from "./static-compression.js";
import { apiCompression } from "./api-compression.js";
import { listRoomsResponse, serializeRoomEvent } from "./room-list.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prototypeRoot = path.resolve(__dirname, "../../..");

function readAppVersionMeta(): {
  name: string;
  version: string;
  build: string;
  displayVersion: string;
} {
  let version = "0.1.33";
  let build = "041";
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(prototypeRoot, "package.json"), "utf8")) as {
      version?: string;
      tedcubBuild?: string;
    };
    if (raw.version && typeof raw.version === "string") version = raw.version.trim();
    if (raw.tedcubBuild && typeof raw.tedcubBuild === "string") build = raw.tedcubBuild.trim();
  } catch {
    // fallback to defaults
  }
  return {
    name: "Tedcub",
    version,
    build,
    displayVersion: `v${version} (${build})`,
  };
}

function computeBackendCodeMtimeMs(rootDir: string): number {
  let latestMs = 0;
  const checkFile = (filePath: string) => {
    try {
      const st = fs.statSync(filePath);
      if (st.mtimeMs > latestMs) latestMs = st.mtimeMs;
    } catch {
      // ignore missing paths
    }
  };
  const walkSrc = (dirPath: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        walkSrc(fullPath);
      } else if (
        entry.isFile() &&
        !entry.name.startsWith("verify-") &&
        !entry.name.startsWith("bench-") &&
        (entry.name.endsWith(".ts") || entry.name.endsWith(".mts") || entry.name.endsWith(".mjs") || entry.name.endsWith(".json"))
      ) {
        checkFile(fullPath);
      }
    }
  };
  checkFile(path.join(rootDir, "package.json"));
  checkFile(path.join(rootDir, "packages", "server", "dist", "server.mjs"));
  for (const pkg of ["sop-kernel", "harness-auth", "provider-plugins", "harness-pi", "server"]) {
    walkSrc(path.join(rootDir, "packages", pkg, "src"));
  }
  return Math.round(latestMs);
}

const serverStartedAtMs = Date.now();
const serverBootCodeMtimeMs = computeBackendCodeMtimeMs(prototypeRoot);

const appVersionMeta = readAppVersionMeta();
const isDevPrototype =
  !prototypeRoot.includes(".app/Contents/") &&
  fs.existsSync(path.join(prototypeRoot, "packages", "server", "src", "index.ts"));
let cachedBackendStaleProbe: { checkedAtMs: number; stale: boolean } | null = null;
function isBackendCodeStale(): boolean {
  if (!isDevPrototype) return false;
  const now = Date.now();
  if (cachedBackendStaleProbe && now - cachedBackendStaleProbe.checkedAtMs < 1500) {
    return cachedBackendStaleProbe.stale;
  }
  const latestMeta = readAppVersionMeta();
  const versionChanged =
    latestMeta.version !== appVersionMeta.version || latestMeta.build !== appVersionMeta.build;
  const codeChanged = computeBackendCodeMtimeMs(prototypeRoot) > serverBootCodeMtimeMs + 1500;
  const stale = versionChanged || codeChanged;
  cachedBackendStaleProbe = { checkedAtMs: now, stale };
  return stale;
}
// Zero-path-leak handle for agents: `node "$TEDCUB_DETACH_SCRIPT" --log <file> -- <cmd>` launches long jobs
// in their own session so they survive the agy daemon's process-group cleanup (macOS has no `setsid`).
if (!process.env.TEDCUB_DETACH_SCRIPT) {
  const detachScript = path.join(prototypeRoot, "scripts", "detach.mjs");
  if (fs.existsSync(detachScript)) process.env.TEDCUB_DETACH_SCRIPT = detachScript;
}
const defaultDataDir = process.env.TEDCUB_DATA_DIR?.trim()
  ? path.resolve(process.env.TEDCUB_DATA_DIR.trim())
  : path.resolve(prototypeRoot, "../data");
if (!process.env.TEDCUB_RUNTIME_JOBS_FILE) {
  process.env.TEDCUB_RUNTIME_JOBS_FILE = path.join(defaultDataDir, "runtime-jobs.json");
}

// Load user-persistent .env inside dataDir first (survives app bundle auto-updates),
// then fall back to prototypeRoot/.env for any unset defaults without overriding explicit env vars.
dotenv.config({ path: path.join(defaultDataDir, ".env") });
dotenv.config({ path: path.join(prototypeRoot, ".env") });

const port = Number(process.env.PORT || 3789);
const softLimit = Number(process.env.ROLLOVER_SOFT_TOKEN_LIMIT || 60000);
const windowTurns = Number(process.env.ROLLOVER_WINDOW_TURNS || 6);
const sopHubDir = process.env.SOP_HUB_DIR?.trim() || null;
const sopCoreDir = process.env.SOP_CORE_DIR?.trim() || null;

const kernel = new SopKernel({
  dataDir: defaultDataDir,
  rolloverSoftTokenLimit: Number.isFinite(softLimit) && softLimit > 0 ? softLimit : 60000,
  rolloverWindowTurns: Number.isFinite(windowTurns) && windowTurns > 0 ? windowTurns : 6,
  sopHubDir,
  sopCoreDir,
});

const llmConfigFilePath = path.join(defaultDataDir, "tedcub-llm-config.json");

interface PersistedLlmConfig {
  mode?: EngineMode;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  effort?: ThinkingEffort;
  modules?: Partial<Record<EngineMode, ProviderModuleConfig>>;
  fallbackModule?: EngineMode | null;
  lastWorking?: { mode: EngineMode; model: string; updatedAt: string } | null;
  updatedAt?: string;
}

function normalizeEngineMode(raw: unknown): EngineMode {
  if (
    raw === "gemini-cli" ||
    raw === "claude-cli" ||
    raw === "codex-cli" ||
    raw === "opencode-cli" ||
    raw === "ninerouter" ||
    raw === "zengate" ||
    raw === "ollama" ||
    raw === "openai-compatible" ||
    raw === "demo"
  ) {
    return raw;
  }
  return "demo";
}

function loadPersistedLlmConfig(): PersistedLlmConfig | null {
  try {
    if (!fs.existsSync(llmConfigFilePath)) return null;
    const raw = JSON.parse(fs.readFileSync(llmConfigFilePath, "utf8")) as PersistedLlmConfig;
    if (!raw || typeof raw !== "object") return null;
    return raw;
  } catch {
    return null;
  }
}

function savePersistedLlmConfig(patch: PersistedLlmConfig): void {
  try {
    fs.mkdirSync(path.dirname(llmConfigFilePath), { recursive: true });
    const prev = loadPersistedLlmConfig() || {};
    const next: PersistedLlmConfig = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(llmConfigFilePath, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch (err) {
    console.warn("[Config] failed to persist tedcub-llm-config.json:", err);
  }
}

const persistedLlm = loadPersistedLlmConfig();
const initialLlmMode =
  (persistedLlm?.mode as EngineMode | undefined) ||
  (process.env.LLM_MODE as EngineMode | undefined);
const initialLlmBaseUrl = persistedLlm?.baseUrl || process.env.LLM_BASE_URL || "";
const initialLlmApiKey = persistedLlm?.apiKey || process.env.LLM_API_KEY || "";
const initialLlmModel =
  persistedLlm?.model || process.env.LLM_MODEL || "";

const engine = new ChatSopEngine(kernel, {
  mode: initialLlmMode,
  baseUrl: initialLlmBaseUrl,
  apiKey: initialLlmApiKey,
  model: initialLlmModel,
  effort: isThinkingEffort(persistedLlm?.effort) ? persistedLlm.effort : undefined,
});

const llmCatalog = new LlmCatalog();
const quotaMonitor = new QuotaMonitor(path.join(defaultDataDir, "quota-snapshot.json"));
engine.setModelCapabilityResolver(({ mode, model, baseUrl }) => {
  const capability = llmCatalog.peek(mode, model, mode === "openai-compatible" ? baseUrl : undefined);
  return capability ? {
    contextWindow: capability.contextWindow,
    supportsMaxEffort: capability.effortLevels.includes("max"),
  } : undefined;
});
engine.setOnCompletedTurn(({ mode, model }) => {
  if (mode === "gemini-cli") quotaMonitor.schedule("agy");
  if (mode === "claude-cli" || mode === "codex-cli" || (mode === "openai-compatible" && /^(deepseek|xiaomi)\//.test(model))) {
    quotaMonitor.schedule("magpie");
  }
});

function publicLlmSelection<T extends { mode: string; model: string; effort?: ThinkingEffort }>(selection: T): T {
  if (selection.mode !== "gemini-cli") return selection;
  const legacy = splitAgyModel(selection.model);
  return { ...selection, model: legacy.model, effort: selection.effort ?? legacy.effort };
}

function effortSupported(mode: EngineMode, model: string, effort: ThinkingEffort, baseUrl?: string): boolean {
  if (mode === "claude-cli" && !["low", "medium", "high", "xhigh", "max"].includes(effort)) return false;
  if (mode === "gemini-cli" && !["low", "medium", "high", "xhigh"].includes(effort)) return false;
  if (!["gemini-cli", "claude-cli", "codex-cli", "openai-compatible"].includes(mode)) return false;
  const advertised = llmCatalog.peek(mode, model, baseUrl, true);
  return !advertised || advertised.effortLevels.includes(effort);
}

function publicRoom(room: VirtualRoom) {
  const segment = room.segments.find((item) => item.segmentId === room.activeSegmentId);
  const preference = room.preferredLlm && publicLlmSelection(room.preferredLlm);
  const llm = preference || engine.getLlmSelection();
  const mode = segment?.contextUsage?.provider ?? llm.mode;
  const model = segment?.contextUsage?.model ?? llm.model;
  const ctx = kernel.getContextConfig();
  const resolved = resolveEffectiveSoftTokenLimit({
    mode: ctx.rolloverSoftTokenMode === "manual" ? "manual" : "auto",
    configuredLimit: ctx.rolloverSoftTokenLimit,
    provider: mode, model,
    modelTokenOverrides: ctx.modelTokenOverrides,
  });
  const softTokenLimit = resolved.activeOverride || ctx.rolloverSoftTokenLimit >= 10_000
    ? resolved.effectiveLimit : ctx.rolloverSoftTokenLimit;
  const contextWindow = segment?.contextUsage?.contextWindow ?? llmCatalog.peek(mode, model)?.contextWindow
    ?? (resolved.profile.contextTier === "large-200k+" ? 200_000
      : resolved.profile.contextTier === "local-compact" ? 16_000 : 128_000);
  return {
    ...room,
    preferredLlm: preference,
    contextTelemetry: segment ? buildContextTelemetry(segment, contextWindow, softTokenLimit) : null,
  };
}

function publicTurnEvent<T>(event: T): T {
  const ev = event as { type?: string; room?: VirtualRoom; result?: { room?: VirtualRoom } };
  const room = ev.result?.room ?? ev.room;
  if (!room) return event;
  const updated = publicRoom(room);
  return {
    ...event,
    ...(ev.result?.room ? { result: { ...ev.result, room: updated, contextTelemetry: updated.contextTelemetry } } : { room: updated }),
    contextTelemetry: updated.contextTelemetry,
  };
}

engine.setOnLastWorkingChanged((route) => {
  savePersistedLlmConfig({ lastWorking: route });
});

engine.setOnActiveLlmChanged(() => {
  const cfg = engine.getLlmPublicConfig();
  const fbCfg = engine.getPersistedFallbackConfig();
  savePersistedLlmConfig({
    mode: cfg.mode,
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    model: cfg.model,
    effort: cfg.effort,
    modules: engine.getPersistedModulesSnapshot(),
    fallbackModule: fbCfg.fallbackModule,
    lastWorking: fbCfg.lastWorking,
  });
});

// Zero-config modular bootstrap:
// - Restores saved module toggles & fallback safety net if present, or auto-enables detected local CLIs + available free pool (9Router #1 -> ZenGate #2)
// - Self-heals stale disabled/missing CLI toggles and warms enabled free gateways in background
engine
  .bootstrapEnabledModules(persistedLlm?.modules, {
    fallbackModule: persistedLlm?.fallbackModule ?? null,
    lastWorking: persistedLlm?.lastWorking ?? null,
  })
  .then(({ changed, modules }) => {
    const cfg = engine.getLlmPublicConfig();
    const fbCfg = engine.getPersistedFallbackConfig();
    const enabledNames = modules
      .filter((m) => m.enabled && m.available)
      .map((m) => m.id)
      .join(", ");
    if (changed) {
      savePersistedLlmConfig({
        mode: cfg.mode,
        baseUrl: cfg.baseUrl || persistedLlm?.baseUrl,
        model: cfg.model,
        effort: cfg.effort,
        modules: engine.getPersistedModulesSnapshot(),
        fallbackModule: fbCfg.fallbackModule,
        lastWorking: fbCfg.lastWorking,
      });
    }
    console.log(
      `[Modules] active=${cfg.mode} (${cfg.model}) | enabled=[${enabledNames || "demo"}] | fallback=${cfg.fallback?.effectiveModuleId || "none"} (${cfg.fallback?.effectiveReason || "none"})`,
    );
  })
  .catch((err) => {
    console.warn("Provider modules bootstrap warning:", err);
  });

const app = new Hono();
const activeTurnHub = new ActiveTurnHub(createInflightTurnHooks(kernel));
const squadRunner = new SquadPipelineRunner({ kernel, engine, activeTurnHub });
reconcileInterruptedTurns(kernel);
const schedulerRunner = new SchedulerRunner({
  kernel,
  engine,
  activeTurnHub,
  resourceGate,
  onRoomMessagesChanged: emitRoomMessagesUpdated,
});
function emitListenerSet<T>(listeners: Set<(payload: T) => void>, payload: T): void {
  for (const fn of Array.from(listeners)) {
    try {
      fn(payload);
    } catch {
      listeners.delete(fn);
    }
  }
}

const roomUpdateListeners = new Set<(room: VirtualRoom) => void>();
function emitRoomUpdated(room: VirtualRoom): void {
  activeTurnHub.syncRoom(room);
  emitListenerSet(roomUpdateListeners, publicRoom(room));
}

const roomDeleteListeners = new Set<(roomId: string) => void>();
function emitRoomDeleted(roomId: string): void {
  emitListenerSet(roomDeleteListeners, roomId);
}

const roomMessagesUpdateListeners = new Set<(ev: { roomId: string; room?: VirtualRoom }) => void>();
function emitRoomMessagesUpdated(roomId: string, room?: VirtualRoom): void {
  emitListenerSet(roomMessagesUpdateListeners, { roomId, room: room ? publicRoom(room) : undefined });
}

const workflowRunner = new WorkflowRunner({
  kernel,
  dataDir: defaultDataDir,
  tedcubRoot: prototypeRoot,
  engine,
  activeTurnHub,
  getEnabledModes: () => {
    const pub = engine.getLlmPublicConfig();
    const set = new Set<string>();
    if (pub.mode) set.add(pub.mode);
    for (const m of engine.getModulesPublicState()) {
      if (m.enabled) set.add(m.id);
    }
    set.add("openai-compatible");
    return set;
  },
  onRoomMutated: (_roomId, room) => {
    if (room) emitRoomUpdated(room);
  },
  onRoomMessagesUpdated: (roomId, room) => {
    emitRoomMessagesUpdated(roomId, room);
  },
  wakeProjectBotForGate: ({ projectRoomId, prompt }) => {
    if (activeTurnHub.getRunningRun(projectRoomId)) return;
    const room = kernel.getRoom(projectRoomId);
    if (!room) return;
    const activeModel = engine.getActiveModelInfo().model;
    const turn = activeTurnHub.createRun(projectRoomId, prompt, undefined, activeModel, {
      source: "schedule",
    });
    void (async () => {
      try {
        const res = await engine.sendMessage(
          projectRoomId,
          prompt,
          (ev) => activeTurnHub.pushEvent(turn, ev),
          {
            personaId: room.primaryPersonaId || room.personas[0]?.id,
            signal: turn.abortController.signal,
          },
        );
        emitRoomMessagesUpdated(projectRoomId, res.room);
      } catch (err) {
        activeTurnHub.failRun(turn, err instanceof Error ? err.message : String(err));
      } finally {
        activeTurnHub.markRunSettled(turn);
      }
    })();
  },
});
const workflowHost = workflowRunner.createToolHost();
engine.setWorkflowHost(workflowHost);

const lanAccess = new LanAccessManager(defaultDataDir);
const lanLoginLimiter = new LanLoginRateLimiter();
const staticCompression = new StaticCompressionCache();

const sleepGuard = new SleepGuard({
  listRooms: () => kernel.listRooms(),
  listRunningTurnRoomIds: () => activeTurnHub.listRunningRoomIds(),
  listRunningInteractiveTurnRoomIds: () => activeTurnHub.listRunningInteractiveRoomIds(),
  isSquadGroupRunning: (groupRoomId) =>
    squadRunner.isGroupRunning(groupRoomId) ||
    workflowRunner.listRuns(groupRoomId).runs.some((r) => r.status === "running"),
  hasRunningScheduledWork: () => activeTurnHub.hasRunningScheduleTurn(),
  getGlobalMode: () => lanAccess.getEffectiveSleepGuardMode(),
  getGlobalIdleTimeoutMs: () => lanAccess.getEffectiveSleepGuardIdleMs(),
  autoResetDelayMs: 300,
  onAutoResetRooms: (roomIds) => {
    for (const roomId of roomIds) {
      const existing = kernel.getRoom(roomId);
      if (!existing || !existing.preventSleep || existing.archived) continue;
      try {
        const updated = kernel.updateRoom(roomId, { preventSleep: false });
        console.log(`[SleepGuard] auto-reset preventSleep=false for finished room=${roomId}`);
        emitRoomUpdated(updated);
      } catch {
        // ignore concurrently deleted rooms
      }
    }
  },
});
activeTurnHub.subscribeGlobalStatus((ev) => {
  const isSupersededAbort =
    ev.status === "aborted" &&
    (ev.abortReason === "user_append_steer" || ev.abortReason === "superseded_by_new_turn");
  sleepGuard.sync(
    isSupersededAbort ? { suppressAutoResetRoomIds: [ev.roomId] } : undefined,
  );
});
squadRunner.subscribeRunningState(() => {
  sleepGuard.sync();
});
squadRunner.subscribe(() => {
  sleepGuard.sync();
});
workflowRunner.subscribe(() => {
  sleepGuard.sync();
});
kernel.onScheduledTasksChanged(() => {
  sleepGuard.sync();
});
const iosSimulatorPlugin = new IosSimulatorPluginManager({ dataDir: defaultDataDir });
engine.setIosSimulatorPlugin(iosSimulatorPlugin);
const coreCapabilities = new CoreCapabilitiesManager({ dataDir: defaultDataDir });
engine.setCoreCapabilities(coreCapabilities);

// Startup auto-sync for local AgentLimb extension copy (silent no-op for Web Store users)
try {
  const extSync = coreCapabilities.syncInstalledAgentLimbExtensionIfOutdated();
  if (extSync.synced) {
    console.log(
      `[Tedcub] Auto-synced local AgentLimb extension: v${extSync.previousVersion || "unknown"} -> v${extSync.version || "latest"}`,
    );
  }
} catch {
  // non-fatal startup sync
}

// Background once-per-app-version sync for installed & enabled iOS Simulator plugin
setImmediate(() => {
  const appMeta = readAppVersionMeta();
  void iosSimulatorPlugin
    .syncOnAppUpgrade(appMeta.displayVersion)
    .then((res) => {
      if (res.updated) {
        console.log(
          `[Tedcub] Auto-updated iOS Simulator plugin: ${res.previousSha?.slice(0, 7) || "unknown"} -> ${res.currentSha?.slice(0, 7) || "latest"}`,
        );
      }
    })
    .catch(() => {
      // non-fatal offline / git failure
    });
});
const mcpAuthToken = crypto.randomBytes(20).toString("hex");
app.use("/api/*", apiCompression);
app.use(
  "/api/*",
  cors({
    origin: (origin) => {
      if (!origin) return undefined;
      const cfg = lanAccess.getConfig();
      return isAllowedLocalOrLanOrigin(origin, cfg.enabled, cfg.customRemoteUrl)
        ? origin
        : undefined;
    },
    credentials: true,
  }),
);

function getRemoteAddressFromContext(c: Context): string {
  const envObj = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  if (!envObj?.incoming) {
    // Synthetic Hono `app.request(...)` calls without a Node HTTP socket have no `incoming`.
    return "127.0.0.1";
  }
  return envObj.incoming.socket?.remoteAddress || "";
}

function isLocalDesktopRequest(c: Context): boolean {
  return isDirectLoopbackRequest({
    remoteAddress: getRemoteAddressFromContext(c),
    hostHeader: c.req.header("host"),
    originHeader: c.req.header("origin"),
    getHeader: (name) => c.req.header(name),
  });
}

function isRequestHttps(c: Context): boolean {
  const fwdProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (fwdProto === "https") return true;
  const cfVisitor = c.req.header("cf-visitor") ?? "";
  if (cfVisitor.includes('"https"')) return true;
  return c.req.url.toLowerCase().startsWith("https://");
}

app.use("/api/*", async (c, next) => {
  const isLoopback = isLocalDesktopRequest(c);
  const reqPath = c.req.path;
  if (!isLoopback) {
    if (!lanAccess.getConfig().enabled) {
      return c.json({ error: "LAN access is disabled" }, 403);
    }
    if (
      reqPath !== "/api/lan/status" &&
      reqPath !== "/api/lan/login" &&
      reqPath !== "/api/lan/logout"
    ) {
      if (reqPath === "/api/mcp") {
        return c.json({ error: "MCP endpoint is localhost-only" }, 403);
      }
      const ok = lanAccess.isRequestAuthenticated({
        cookieHeader: c.req.header("cookie"),
        authorizationHeader: c.req.header("authorization"),
        passcodeHeader: c.req.header("x-tedcub-lan-code"),
      });
      if (!ok) {
        return c.json({ error: "LAN authentication required", lanAuthRequired: true }, 401);
      }
    }
  }
  const method = c.req.method.toUpperCase();
  const isMutatingUserApi =
    (method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE") &&
    reqPath !== "/api/lan/login" &&
    reqPath !== "/api/lan/logout" &&
    reqPath !== "/api/runtime/trim-idle" &&
    reqPath !== "/api/runtime/system-wake" &&
    reqPath !== "/api/plugins/ios-simulator/tab-closed" &&
    reqPath !== "/api/plugins/ios-simulator/sleep" &&
    reqPath !== "/api/mcp";
  const isRemoteRoomRead =
    !isLoopback &&
    method === "GET" &&
    /^\/api\/rooms\/[^/]+\/messages$/.test(reqPath);
  if (isMutatingUserApi || isRemoteRoomRead) {
    sleepGuard.recordActivity();
  }
  return next();
});

let workspaceHost: ReturnType<typeof createWorkspaceHost> | null = null;

/**
 * Immediately terminates all background execution (turn controller, pending approvals,
 * active SSE turn hub state, and isolated child process group) for a room that is being
 * deleted, cleared, hidden, dissolved, or unfollowed.
 */
function terminateRoomBackgroundWork(
  roomId: string,
  reason: string,
  options?: { force?: boolean; clearSessionGrants?: boolean },
) {
  const shouldAbandonSquad =
    reason === "room_cleared" ||
    reason === "room_deleted" ||
    reason === "group_dissolved" ||
    reason === "room_archived";
  if (shouldAbandonSquad) {
    void squadRunner.abandonFlow(roomId).catch(() => {});
  } else {
    void squadRunner.stopFlowByRoom(roomId, "group", { reason }).catch(() => {});
  }
  if (shouldAbandonSquad || reason === "room_deleted") {
    schedulerRunner.cancelTasksForRoom(roomId);
    kernel.purgeScheduledTasksForRoom(roomId);
  }
  const execRes = engine.terminateRoomExecution(roomId, reason, options);
  const hubAborted = activeTurnHub.forceAbortRoom(roomId);
  sleepGuard.sync();
  if (
    execRes.abortedController ||
    execRes.terminatedExecutions > 0 ||
    execRes.disposedDaemons > 0 ||
    execRes.cancelledApprovals > 0 ||
    hubAborted
  ) {
    console.log(
      `[ProcessGuard] terminated room=${roomId} reason=${reason} execs=${execRes.terminatedExecutions} daemons=${execRes.disposedDaemons} approvals=${execRes.cancelledApprovals} pids=[${execRes.killedPids.join(",")}]`,
    );
  }
  return { ...execRes, hubAborted };
}

/**
 * Authoritative whitelist safeguard: compares every tracked active turn, approval, and
 * Tedcub-owned child process against the visible non-archived rooms in SopKernel.
 * Any background task belonging to a room the user can no longer see is killed immediately.
 */
function reconcileAllWithWhitelist(reason = "whitelist_reconcile") {
  const whitelist = engine.getVisibleRoomWhitelist();
  const engineRes = engine.reconcileActiveRoomsWithWhitelist(reason);
  const reapedHubRoomIds = activeTurnHub.reconcileWhitelist(whitelist);
  const totalReaped =
    engineRes.reapedCount +
    engineRes.abortedControllers.length +
    engineRes.cancelledApprovals +
    reapedHubRoomIds.length;
  if (totalReaped > 0) {
    console.log(
      `[ProcessGuard:Reaper] reason=${reason} reapedExecs=${engineRes.reapedCount} controllers=${engineRes.abortedControllers.length} hubRuns=${reapedHubRoomIds.length} approvals=${engineRes.cancelledApprovals} pids=[${engineRes.killedPids.join(",")}]`,
    );
  }
  return {
    ...engineRes,
    reapedHubRoomIds,
    whitelistCount: whitelist.size,
  };
}

const stopPeriodicWhitelistReaper = (() => {
  const intervalMs = Math.max(
    1_000,
    Number(process.env.PROCESS_WHITELIST_REAPER_MS || 5_000) || 5_000,
  );
  let timer: NodeJS.Timeout | null = null;
  let disposed = false;

  const hasActiveWork = () =>
    processGuard.getActiveCount() > 0 ||
    activeTurnHub.listRunningRoomIds().length > 0 ||
    engine.authManager.listPending().length > 0;

  const syncTimer = () => {
    if (disposed) return;
    if (hasActiveWork()) {
      if (!timer) {
        timer = setInterval(() => {
          try {
            reconcileAllWithWhitelist("periodic_whitelist_reaper");
          } catch (err) {
            console.warn("[ProcessGuard:Reaper] sweep warning:", err);
          } finally {
            if (!hasActiveWork() && timer) {
              clearInterval(timer);
              timer = null;
            }
          }
        }, intervalMs);
        timer.unref();
      }
    } else if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const unsubGuard = processGuard.onActiveCountChange(() => syncTimer());
  const unsubTurns = activeTurnHub.subscribeGlobalStatus(() => syncTimer());
  syncTimer();

  return () => {
    disposed = true;
    unsubGuard();
    unsubTurns();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
})();

/**
 * Streams a server-owned ActiveTurnRun to a browser SSE subscriber.
 * Disconnecting/refreshing the browser tab ONLY unsubscribes this HTTP stream
 * and NEVER kills the underlying AI turn; only explicit POST /abort cancels it.
 */
function streamAttachedRunResponse(
  c: Context,
  run: ActiveTurnRun,
  options?: { emitSnapshotFirst?: boolean; kickoff?: () => void },
) {
  c.header("Content-Type", "text/event-stream; charset=utf-8");
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("Connection", "keep-alive");
  c.header("X-Accel-Buffering", "no");
  c.header("X-Tedcub-Run-Id", run.runId);

  return streamSSE(c, async (stream) => {
    let writeChain = Promise.resolve();
    let closed = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    let unsubscribe: (() => void) | null = null;
    let unsubSchedules: (() => void) | null = null;
    let unsubScheduleTriggered: (() => void) | null = null;
    let unsubPluginOpenPane: (() => void) | null = null;
    let unsubRoomUpdated: (() => void) | null = null;
    let unsubRoomDeleted: (() => void) | null = null;
    let unsubRoomMessagesUpdated: (() => void) | null = null;
    const closeSubscriber = () => {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
      unsubSchedules?.();
      unsubSchedules = null;
      unsubScheduleTriggered?.();
      unsubScheduleTriggered = null;
      unsubPluginOpenPane?.();
      unsubPluginOpenPane = null;
      unsubRoomUpdated?.();
      unsubRoomUpdated = null;
      unsubRoomDeleted?.();
      unsubRoomDeleted = null;
      unsubRoomMessagesUpdated?.();
      unsubRoomMessagesUpdated = null;
      resolveDone();
    };

    const enqueue = (fn: () => Promise<unknown>) => {
      writeChain = writeChain
        .then(async () => {
          if (!closed) await fn();
        })
        .catch(() => {
          closeSubscriber();
        });
    };

    stream.onAbort(closeSubscriber);
    const reqSignal = c.req.raw.signal;
    if (reqSignal) {
      if (reqSignal.aborted) {
        closeSubscriber();
      } else {
        reqSignal.addEventListener("abort", closeSubscriber, { once: true });
      }
    }

    enqueue(() => stream.write(": connected\n\n"));
    enqueue(() =>
      stream.writeSSE({
        event: "run_started",
        data: JSON.stringify({
          type: "run_started",
          runId: run.runId,
          roomId: run.roomId,
          kind: run.kind,
        }),
      }),
    );

    const heartbeat = setInterval(() => {
      enqueue(() => stream.write(": ping\n\n"));
    }, 10_000);

    try {
      if (!closed) {
        if (options?.emitSnapshotFirst) {
          const snap = activeTurnHub.getSnapshot(run);
          enqueue(() =>
            stream.writeSSE({
              event: "turn_snapshot",
              data: JSON.stringify(snap),
            }),
          );
        }

        if (run.status !== "running") {
          if (run.terminalEvent) {
            const term = run.terminalEvent;
            enqueue(() =>
              stream.writeSSE({
                event: term.type,
                data: JSON.stringify(publicTurnEvent(term)),
              }),
            );
          }
          resolveDone();
        } else {
          unsubscribe = activeTurnHub.subscribe(run, (ev) => {
            enqueue(() =>
              stream.writeSSE({
                event: ev.type,
                data: JSON.stringify(publicTurnEvent(ev)),
              }),
            );
            if (
              ev.type === "done" ||
              ev.type === "aborted" ||
              ev.type === "error" ||
              ev.type === "review_done" ||
              ev.type === "review_aborted"
            ) {
              unsubscribe?.();
              unsubscribe = null;
              resolveDone();
            }
          });
          options?.kickoff?.();
        }

        await donePromise;
      }
    } finally {
      clearInterval(heartbeat);
      unsubscribe?.();
      unsubscribe = null;
      if (reqSignal) {
        reqSignal.removeEventListener("abort", closeSubscriber);
      }
      await writeChain;
      closed = true;
    }
  });
}

// ==================== Health & Upstream SOP Core ====================

function getActiveTokenOptimizationState(options?: { syncIfAuto?: boolean }) {
  const ctx = kernel.getContextConfig();
  const llm = engine.getLlmPublicConfig();
  const mode = ctx.rolloverSoftTokenMode === "manual" ? "manual" : "auto";
  const resolved = resolveEffectiveSoftTokenLimit({
    mode,
    configuredLimit: ctx.rolloverSoftTokenLimit,
    provider: llm.mode,
    model: llm.model,
    modelTokenOverrides: ctx.modelTokenOverrides,
  });
  if (
    options?.syncIfAuto &&
    (resolved.activeOverride || (mode === "auto" && resolved.profile.matched)) &&
    resolved.effectiveLimit !== ctx.rolloverSoftTokenLimit
  ) {
    kernel.updateContextConfig({
      rolloverSoftTokenLimit: resolved.effectiveLimit,
    });
  }
  const latestCtx = kernel.getContextConfig();
  return {
    mode: latestCtx.rolloverSoftTokenMode === "manual" ? ("manual" as const) : ("auto" as const),
    configuredLimit: latestCtx.rolloverSoftTokenLimit,
    effectiveLimit: resolved.effectiveLimit,
    effectiveSource: resolved.source,
    modelKey: resolved.modelKey,
    activeOverride: resolved.activeOverride,
    presets: [...TOKEN_LIMIT_PRESETS],
    provider: llm.mode,
    model: llm.model,
    profile: resolved.profile,
  };
}

app.get("/api/health", async (c) => {
  await engine.refreshOllamaStateIfStale(10_000);
  const hub = kernel.getHubSnapshot();
  const sopCore = kernel.getUpstreamCoreStatus();
  const authPolicy = engine.authManager.getPolicy();
  const tokenOptimization = getActiveTokenOptimizationState({ syncIfAuto: true });
  return c.json({
    ok: true,
    app: appVersionMeta,
    runtime: {
      pid: process.pid,
      startedAtMs: serverStartedAtMs,
      prototypeRoot,
      dataDir: defaultDataDir,
      codeMtimeMs: serverBootCodeMtimeMs,
      isDevMode: isDevPrototype,
      backendStale: isBackendCodeStale(),
      activeTurnCount: activeTurnHub.listRunningRoomIds().length,
      sleepGuard: sleepGuard.getSnapshot(),
      trafficLight: resourceGate.getSnapshot(),
      lan: {
        enabled: lanAccess.getConfig().enabled,
        sleepGuardMode: lanAccess.getConfig().sleepGuardMode,
        sleepGuardIdleMinutes: lanAccess.getConfig().sleepGuardIdleMinutes,
      },
    },
    kernelConfig: kernel.getContextConfig(),
    tokenOptimization,
    llm: engine.getLlmPublicConfig(),
    modules: engine.getModulesPublicState(),
    providers: engine.listProviderPlugins(),
    detectedClis: detectInstalledExternalClis(),
    auth: {
      preset: authPolicy.preset,
      defaultPreset: authPolicy.preset,
      sandboxMode: authPolicy.sandboxMode,
      approvalPolicy: authPolicy.approvalPolicy,
      allowedDirectoriesCount: authPolicy.allowedDirectories.length,
      pendingCount: engine.authManager.listPending().length,
      governance: normalizeWorkspaceGovernance(authPolicy.governance),
    },
    sopCore,
    hub: {
      connected: hub.connected,
      hubName: hub.hubName,
      workspaceVersion: hub.workspaceVersion,
      nodeCount: hub.nodes.length,
      trailCount: hub.trails.length,
      mountsCount: hub.mounts.length,
      runsCount: hub.runsCount,
    },
  });
});

app.get("/api/hub", (c) => {
  return c.json({ hub: kernel.getHubSnapshot(), sopCore: kernel.getUpstreamCoreStatus() });
});

app.get("/api/sop/status", (c) => {
  return c.json({
    sopCore: kernel.getUpstreamCoreStatus(),
    hub: kernel.getHubSnapshot(),
  });
});

app.post("/api/sop/sync", async (c) => {
  let source: "local" | "upstream" = "local";
  try {
    const body = await c.req.json();
    if (body?.source === "upstream") source = "upstream";
  } catch {
    // default local
  }
  const result = await kernel.syncUpstreamCore(source);
  return c.json(result, result.ok ? 200 : 500);
});

app.post("/api/sop/activate", async (c) => {
  const body = await c.req.json();
  const query = String(body?.query || "*").trim();
  const locale = body?.locale ? normalizeAppLocale(body.locale) : undefined;
  const res = await kernel.activateSopForQuery(query, locale);
  return c.json(res);
});

app.get("/api/sop/check-update", async (c) => {
  const result = await kernel.checkUpstreamCoreUpdate();
  return c.json(result, result.ok ? 200 : 502);
});

function parseSemverParts(raw: string): number[] {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^[vV]/, "");
  if (!cleaned) return [0];
  return cleaned.split(".").map((part) => {
    const m = part.match(/^\d+/);
    return m ? Number(m[0]) : 0;
  });
}

function isRemoteVersionNewer(
  remoteVersion: string,
  remoteBuild: number,
  localVersion: string,
  localBuild: number,
): boolean {
  const pa = parseSemverParts(remoteVersion);
  const pb = parseSemverParts(localVersion);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = i < pa.length ? pa[i] : 0;
    const vb = i < pb.length ? pb[i] : 0;
    if (va !== vb) return va > vb;
  }
  return remoteBuild > localBuild;
}

app.get("/api/update/check", async (c) => {
  const manifestUrl =
    process.env.TEDCUB_UPDATE_URL?.trim() ||
    "https://tedcub.hooosberg.com/downloads/tedcub/version.json";
  const lang = c.req.query("lang") === "en" ? "en" : "zh-Hans";
  const currentVersion = appVersionMeta.version;
  const currentBuild = Number.parseInt(appVersionMeta.build, 10) || 1;
  const checkedAt = Date.now();

  try {
    const res = await fetch(manifestUrl, {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return c.json({
        status: res.status === 404 ? "up_to_date" : "error",
        currentVersion,
        currentBuild,
        progress: 0,
        checkedAt,
        manifestUrl,
        message:
          res.status === 404
            ? lang === "en"
              ? "You are on the latest version."
              : "当前已是最新版本"
            : lang === "en"
              ? `Update server unavailable (HTTP ${res.status})`
              : `更新服务暂不可用（HTTP ${res.status}）`,
      });
    }
    const manifest = (await res.json()) as {
      product_id?: string;
      latest_version?: string;
      latest_build?: number;
      published_at?: string;
      download_url?: string;
      fallback_download_url?: string;
      release_page_url?: Record<string, string>;
      size_bytes?: number;
      notes?: Record<string, string>;
    };
    if (manifest.product_id !== "tedcub" || !manifest.latest_version || !manifest.download_url) {
      return c.json({
        status: "error",
        currentVersion,
        currentBuild,
        progress: 0,
        checkedAt,
        manifestUrl,
        message: lang === "en" ? "Invalid update manifest format" : "更新清单格式校验失败",
      });
    }
    const remoteBuild = Number(manifest.latest_build) || 0;
    const newer = isRemoteVersionNewer(
      manifest.latest_version,
      remoteBuild,
      currentVersion,
      currentBuild,
    );
    if (newer) {
      const notes =
        manifest.notes?.[lang] ??
        manifest.notes?.["zh-Hans"] ??
        manifest.notes?.en;
      const releasePageUrl =
        manifest.release_page_url?.[lang] ??
        manifest.release_page_url?.["zh-Hans"] ??
        manifest.release_page_url?.en;
      return c.json({
        status: "available",
        currentVersion,
        currentBuild,
        progress: 0,
        checkedAt,
        manifestUrl,
        message:
          lang === "en"
            ? `New version v${manifest.latest_version} (${remoteBuild}) available`
            : `发现新版本 v${manifest.latest_version} (${remoteBuild})`,
        release: {
          version: manifest.latest_version,
          build: remoteBuild,
          downloadUrl: manifest.download_url,
          ...(manifest.published_at ? { publishedAt: manifest.published_at } : {}),
          ...(manifest.size_bytes ? { sizeBytes: manifest.size_bytes } : {}),
          ...(notes ? { notes } : {}),
          ...(releasePageUrl ? { releasePageUrl } : {}),
        },
      });
    }
    return c.json({
      status: "up_to_date",
      currentVersion,
      currentBuild,
      progress: 0,
      checkedAt,
      manifestUrl,
      message: lang === "en" ? "You are on the latest version." : "当前已是最新版本",
    });
  } catch (err) {
    return c.json({
      status: "error",
      currentVersion,
      currentBuild,
      progress: 0,
      checkedAt,
      manifestUrl,
      message:
        lang === "en"
          ? `Unable to reach update server (${(err as Error).message})`
          : `暂时无法连接更新服务器（${(err as Error).message}）`,
    });
  }
});

app.get("/api/sop/validate", (c) => {
  const result = kernel.validateSopHubGraph();
  return c.json(result);
});

app.post("/api/sop/backprop", async (c) => {
  const body = await c.req.json();
  const unitRef = String(body?.unitRef || "").trim();
  const title = String(body?.title || "").trim();
  const note = String(body?.note || "").trim();
  const result = kernel.backpropFieldNote(unitRef, title, note);
  return c.json(result, result.ok ? 200 : 400);
});

// ==================== Personas (Global First-Class Registry) ====================

app.get("/api/personas", (c) => {
  return c.json({ personas: kernel.listPersonas() });
});

app.post("/api/personas", async (c) => {
  const body = await c.req.json();
  const persona = kernel.createPersona({
    name: String(body.name || ""),
    role: body.role ? String(body.role) : undefined,
    bio: body.bio ? String(body.bio) : undefined,
    systemPrompt: body.systemPrompt ? String(body.systemPrompt) : undefined,
    avatar: body.avatar ? String(body.avatar) : undefined,
    accentColor: body.accentColor ? String(body.accentColor) : undefined,
    inContacts: typeof body.inContacts === "boolean" ? body.inContacts : undefined,
  });
  return c.json({ persona }, 201);
});

app.patch("/api/personas/:id", async (c) => {
  const personaId = c.req.param("id");
  const body = await c.req.json();
  try {
    const { persona, updatedRooms } = kernel.updatePersona(personaId, {
      name: typeof body.name === "string" ? body.name : undefined,
      avatar: typeof body.avatar === "string" ? body.avatar : undefined,
      role: typeof body.role === "string" ? body.role : undefined,
      bio: typeof body.bio === "string" ? body.bio : undefined,
      systemPrompt: typeof body.systemPrompt === "string" ? body.systemPrompt : undefined,
      accentColor: typeof body.accentColor === "string" ? body.accentColor : undefined,
      inContacts: typeof body.inContacts === "boolean" ? body.inContacts : undefined,
    });
    for (const updatedRoom of updatedRooms) {
      emitRoomUpdated(updatedRoom);
    }
    return c.json({ persona, updatedRooms, rooms: kernel.listRooms(), personas: kernel.listPersonas() });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/personas/:id/contacts", async (c) => {
  const personaId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const inContacts = typeof body.inContacts === "boolean" ? body.inContacts : true;
  try {
    const res = kernel.setPersonaInContacts(personaId, inContacts);
    return c.json(res);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/personas/:id/open-direct", async (c) => {
  const personaId = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as {
    observeOnly?: boolean;
    groupRoomId?: string;
  };
  try {
    const res = kernel.openDirectChatForPersona(personaId, {
      observeOnly: Boolean(body?.observeOnly),
      groupRoomId: typeof body?.groupRoomId === "string" ? body.groupRoomId : undefined,
    });
    return c.json({ ...res, personas: kernel.listPersonas() });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/personas/:id/unfollow", (c) => {
  const personaId = c.req.param("id");
  const affectedDirectRooms = kernel
    .listRooms()
    .filter((r) => r.kind === "direct" && (r.primaryPersonaId === personaId || r.personas.some((p) => p.id === personaId)))
    .map((r) => r.id);
  const res = kernel.unfollowPersona(personaId);
  if (!res.unfollowed) {
    return c.json({ error: "Persona not found" }, 404);
  }
  for (const rid of affectedDirectRooms) {
    terminateRoomBackgroundWork(rid, "persona_unfollowed", {
      force: true,
      clearSessionGrants: true,
    });
    emitRoomDeleted(rid);
  }
  reconcileAllWithWhitelist("persona_unfollowed");
  return c.json(res);
});

// ==================== Uploads (Images & Files) ====================

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const TEXT_MIME_PREFIXES = ["text/", "application/json", "application/xml", "application/javascript", "application/typescript"];
const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".json", ".yaml", ".yml", ".toml", ".csv",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs",
  ".html", ".css", ".sql", ".sh", ".xml", ".log", ".ini", ".env",
]);

function inferContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
  };
  return map[ext] || "application/octet-stream";
}

const SAFE_INLINE_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

app.post("/api/uploads", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON upload payload" }, 400);
  }
  const name = String(body.name || "attachment").trim();
  const mimeType = String(body.mimeType || "application/octet-stream").trim();
  const base64Data = String(body.base64Data || "").trim();
  if (!base64Data) {
    return c.json({ error: "base64Data is required" }, 400);
  }
  if (base64Data.length > Math.ceil(MAX_UPLOAD_BYTES * 1.45)) {
    return c.json({ error: "单个文件不能超过 10MB" }, 413);
  }

  const cleaned = base64Data.includes(",") ? base64Data.split(",").pop() || "" : base64Data;
  const buffer = Buffer.from(cleaned, "base64");
  if (buffer.length === 0) {
    return c.json({ error: "Empty upload payload" }, 400);
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    return c.json({ error: "单个文件不能超过 10MB" }, 413);
  }

  const isImage = mimeType.startsWith("image/") && mimeType !== "image/svg+xml";
  const ext = path.extname(name).toLowerCase();
  const isTextLike =
    !isImage &&
    (TEXT_MIME_PREFIXES.some((p) => mimeType.startsWith(p)) || TEXT_EXTS.has(ext));
  const textExcerpt = isTextLike ? buffer.toString("utf8").slice(0, 4000) : undefined;

  const attachment = kernel.saveUpload({
    name,
    mimeType,
    buffer,
    kind: isImage ? "image" : "file",
    textExcerpt,
  });
  return c.json({ attachment }, 201);
});

app.get("/api/uploads/:name", (c) => {
  const storageName = c.req.param("name");
  const fullPath = kernel.resolveUploadPath(storageName);
  if (!fullPath) {
    return c.json({ error: "Attachment not found" }, 404);
  }
  const buf = fs.readFileSync(fullPath);
  const ext = path.extname(fullPath).toLowerCase();
  const safeInline = SAFE_INLINE_IMAGE_EXTS.has(ext);
  c.header("Content-Type", safeInline ? inferContentType(fullPath) : "application/octet-stream");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Content-Security-Policy", "default-src 'none'; sandbox");
  if (!safeInline) {
    const downloadName = path.basename(fullPath).replace(/["\r\n]/g, "_");
    c.header("Content-Disposition", `attachment; filename="${downloadName}"`);
  }
  c.header("Cache-Control", "public, max-age=31536000, immutable");
  return c.body(buf);
});

// ==================== Pi Layer Capabilities (Read-Only Surface) & Safe Artifact Preview ====================

const ARTIFACT_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".srt": "text/plain; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".ass": "text/plain; charset=utf-8",
  ".ssa": "text/plain; charset=utf-8",
  ".lrc": "text/plain; charset=utf-8",
  ".sub": "text/plain; charset=utf-8",
};

const PREVIEW_CODE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rb", ".swift", ".go", ".rs",
  ".java", ".kt", ".c", ".cpp", ".h", ".hpp", ".cs", ".php", ".sh", ".zsh", ".bash", ".sql", ".css",
  ".scss", ".less", ".xml", ".plist", ".yaml", ".yml", ".toml", ".ini", ".conf", ".diff", ".patch",
  ".vue", ".svelte", ".astro",
]);

const PREVIEW_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif"]);
const PREVIEW_VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".m4v", ".ogv"]);
const PREVIEW_AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"]);
const PREVIEW_SPREADSHEET_EXTS = new Set([".xlsx", ".xls", ".csv", ".tsv"]);

function isSensitiveSecretPath(absPath: string): boolean {
  const norm = absPath.toLowerCase();
  const base = path.basename(norm);
  if (
    norm.includes("/.ssh/") ||
    norm.includes("/.gnupg/") ||
    norm.includes("/.aws/") ||
    norm.includes("/library/keychains/")
  ) {
    return true;
  }
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base === ".npmrc" ||
    base === ".netrc" ||
    base === ".git-credentials" ||
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === "id_ecdsa" ||
    base.endsWith(".pem") ||
    base.endsWith(".p12") ||
    base.endsWith(".key") ||
    base.endsWith(".keystore") ||
    base.endsWith(".jks")
  ) {
    return true;
  }
  return false;
}

function isUnderDir(target: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const MACOS_PACKAGE_EXTS = new Set([
  ".app",
  ".bundle",
  ".framework",
  ".xcodeproj",
  ".xcworkspace",
  ".playground",
  ".pkg",
  ".mpkg",
  ".prefpane",
  ".qlgenerator",
  ".saver",
  ".plugin",
  ".appex",
  ".kext",
  ".rtfd",
  ".pages",
  ".numbers",
]);

function isMacOSPackagePath(targetPath: string): boolean {
  if (process.platform !== "darwin") return false;
  return MACOS_PACKAGE_EXTS.has(path.extname(targetPath).toLowerCase());
}

function decodeFileUriToLocalPath(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw.replace(/^file:\/\//i, ""));
  } catch {
    decoded = raw.replace(/^file:\/\//i, "");
  }
  // Windows file:///C:/... URIs have a leading slash before the drive letter
  if (process.platform === "win32" && /^\/[a-zA-Z]:[\\/]/.test(decoded)) {
    decoded = decoded.slice(1);
  }
  return decoded;
}

function resolveSafeArtifactPath(rawInput: string): { ok: true; absPath: string } | { ok: false; error: string; status: 400 | 403 | 404 } {
  let trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: "path 不能为空", status: 400 };
  }
  if (/^file:\/\//i.test(trimmed)) {
    trimmed = decodeFileUriToLocalPath(trimmed);
  }
  if (!trimmed.startsWith("/api/uploads/")) {
    trimmed = trimmed.replace(/#L\d+(?:-L?\d+)?$/i, "");
  }

  // Support /api/uploads/<storageName> URLs seamlessly
  const uploadMatch = trimmed.match(/\/api\/uploads\/([^/?#]+)$/);
  let candidate = "";
  if (uploadMatch) {
    const resolvedUpload = kernel.resolveUploadPath(decodeURIComponent(uploadMatch[1]));
    if (!resolvedUpload) {
      return { ok: false, error: "上传附件不存在", status: 404 };
    }
    candidate = resolvedUpload;
  } else if (trimmed === "~" || trimmed.startsWith("~/")) {
    candidate = path.resolve(os.homedir(), trimmed.slice(2));
  } else if (path.isAbsolute(trimmed)) {
    candidate = path.resolve(trimmed);
  } else {
    const bases = [
      kernel.getConfig().sopHubDir,
      prototypeRoot,
      defaultDataDir,
    ].filter((b): b is string => Boolean(b));
    candidate = path.resolve(bases[0] || prototypeRoot, trimmed);
    for (const b of bases) {
      const p = path.resolve(b, trimmed);
      if (fs.existsSync(p)) {
        candidate = p;
        break;
      }
    }
  }

  if (isSensitiveSecretPath(candidate)) {
    return { ok: false, error: "安全策略禁止预览密钥/凭证类敏感文件", status: 403 };
  }

  if (!fs.existsSync(candidate)) {
    return { ok: false, error: `文件不存在：${candidate}`, status: 404 };
  }

  const realPath = fs.realpathSync(candidate);
  if (isSensitiveSecretPath(realPath)) {
    return { ok: false, error: "安全策略禁止预览密钥/凭证类敏感文件", status: 403 };
  }

  const policy = engine.authManager.getPolicy();
  const allowedRoots = [
    os.homedir(),
    defaultDataDir,
    kernel.getFallbackWorkspaceDir({ ensure: false }),
    prototypeRoot,
    os.tmpdir(),
    "/tmp",
    "/private/tmp",
    ...(kernel.getConfig().sopHubDir ? [kernel.getConfig().sopHubDir!] : []),
    ...policy.allowedDirectories,
  ];
  const inAllowedRoot = allowedRoots.some((root) => isUnderDir(realPath, root));
  if (!inAllowedRoot && policy.preset !== "full-auto") {
    return {
      ok: false,
      error: "文件不在可预览目录范围内",
      status: 403,
    };
  }

  return { ok: true, absPath: realPath };
}

function classifyPreviewKind(
  ext: string,
  fileName = "",
):
  | "markdown"
  | "html"
  | "image"
  | "svg"
  | "pdf"
  | "video"
  | "audio"
  | "docx"
  | "spreadsheet"
  | "json"
  | "code"
  | "text"
  | "unsupported" {
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return "markdown";
  if (ext === ".html" || ext === ".htm") return "html";
  if (PREVIEW_IMAGE_EXTS.has(ext)) return "image";
  if (ext === ".svg") return "svg";
  if (ext === ".pdf") return "pdf";
  if (PREVIEW_VIDEO_EXTS.has(ext)) return "video";
  if (PREVIEW_AUDIO_EXTS.has(ext)) return "audio";
  if (ext === ".docx") return "docx";
  if (PREVIEW_SPREADSHEET_EXTS.has(ext)) return "spreadsheet";
  if (ext === ".json" || ext === ".jsonl") return "json";
  if (PREVIEW_CODE_EXTS.has(ext)) return "code";
  if ([".txt", ".log", ".srt", ".vtt", ".ass", ".ssa", ".lrc", ".sub"].includes(ext)) return "text";
  if (!ext && fileName) {
    const lowerName = fileName.toLowerCase();
    if (lowerName === "readme") return "markdown";
    if (
      ["license", "notice", "copying", "authors", "changelog", "contributing", "security"].includes(
        lowerName,
      )
    ) {
      return "text";
    }
  }
  return "unsupported";
}

app.get("/api/pi/capabilities", async (c) => {
  const iosStatus = await iosSimulatorPlugin.getStatus().catch(() => null);
  const coreCapabilitiesStatus = await coreCapabilities.getStatus(false).catch(() => null);
  const providerPlugins = engine.listProviderPlugins().map((p) => ({
    id: p.id,
    name: p.name,
    nameZh: p.nameZh,
    shortName: p.shortName,
    shortNameZh: p.shortNameZh,
    kind: p.kind,
    active: p.active,
    description: p.description,
    descriptionZh: p.descriptionZh,
    capabilities: {
      streamingThought: p.capabilities.streamingThought,
      permissionBridge: p.capabilities.permissionBridge,
      ownsHarnessTools: p.capabilities.ownsHarnessTools,
      usageSemantics: p.capabilities.usageSemantics,
    },
  }));
  const snapshot = getPiCapabilitiesSnapshot({
    sopHubDir: kernel.getConfig().sopHubDir || undefined,
    localMcpUrl: engine.getLocalMcpEndpoint()?.url,
    iosSimulatorEnabled: Boolean(iosStatus?.installed && iosStatus?.enabled),
    coreCapabilitiesStatus,
    contextPlugins: engine.listContextPlugins(),
    providerPlugins,
  });
  const llmPub = engine.getLlmPublicConfig();
  return c.json({
    capabilities: snapshot,
    engineMode: llmPub.mode,
    model: llmPub.model,
  });
});

app.get("/api/artifacts/meta", (c) => {
  const rawPath = c.req.query("path") || "";
  const resolved = resolveSafeArtifactPath(rawPath);
  if (!resolved.ok) {
    return c.json({ error: resolved.error }, resolved.status);
  }
  const absPath = resolved.absPath;
  const stat = fs.statSync(absPath);
  const rawIsDir = stat.isDirectory();
  const isPackage = rawIsDir && isMacOSPackagePath(absPath);
  const isDirectory = rawIsDir && !isPackage;
  const ext = isDirectory ? "" : path.extname(absPath).toLowerCase();
  const previewKind =
    isDirectory || isPackage
      ? "unsupported"
      : classifyPreviewKind(ext, path.basename(absPath));
  const mimeType = isDirectory
    ? "inode/directory"
    : isPackage && ext === ".app"
      ? "application/x-apple-application"
      : isPackage
        ? "application/x-apple-package"
        : ARTIFACT_MIME_MAP[ext] || "application/octet-stream";

  let textContent: string | undefined;
  let truncated = false;
  const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
  if (
    !isDirectory &&
    !isPackage &&
    ["markdown", "html", "json", "code", "text"].includes(previewKind)
  ) {
    const buf = fs.readFileSync(absPath);
    if (buf.length > MAX_TEXT_PREVIEW_BYTES) {
      textContent = buf.subarray(0, MAX_TEXT_PREVIEW_BYTES).toString("utf8");
      truncated = true;
    } else {
      textContent = buf.toString("utf8");
    }
  }

  return c.json({
    artifact: {
      name: path.basename(absPath),
      path: absPath,
      dirPath: isDirectory ? absPath : path.dirname(absPath),
      ext,
      isDirectory,
      isPackage,
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      mimeType,
      previewKind,
      textContent,
      truncated,
      rawUrl: `/api/artifacts/raw?path=${encodeURIComponent(absPath)}`,
    },
  });
});

app.get("/api/artifacts/raw", (c) => {
  const rawPath = c.req.query("path") || "";
  const resolved = resolveSafeArtifactPath(rawPath);
  if (!resolved.ok) {
    return c.json({ error: resolved.error }, resolved.status);
  }
  const absPath = resolved.absPath;
  const stat = fs.statSync(absPath);
  if (stat.isDirectory()) {
    return c.json({ error: "Cannot stream a directory" }, 400);
  }
  const ext = path.extname(absPath).toLowerCase();
  const isMedia = PREVIEW_VIDEO_EXTS.has(ext) || PREVIEW_AUDIO_EXTS.has(ext);
  const maxBytes = isMedia ? 512 * 1024 * 1024 : 50 * 1024 * 1024;
  if (stat.size > maxBytes) {
    return c.json({ error: "文件体积超出内置预览上限" }, 413);
  }
  const mime = ARTIFACT_MIME_MAP[ext] || "application/octet-stream";

  // Support HTTP Byte-Range requests so WKWebView / Safari <video> & <audio> players stream and scrub smoothly
  const rangeHeader = c.req.header("range");
  if (rangeHeader && stat.size > 0) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const requestedEnd = match[2] ? Number.parseInt(match[2], 10) : Math.min(stat.size - 1, start + 4 * 1024 * 1024 - 1);
      const end = Math.min(stat.size - 1, requestedEnd);
      if (!Number.isNaN(start) && !Number.isNaN(end) && start <= end && start < stat.size) {
        const chunkLen = end - start + 1;
        const chunk = Buffer.allocUnsafe(chunkLen);
        const fd = fs.openSync(absPath, "r");
        try {
          fs.readSync(fd, chunk, 0, chunkLen, start);
        } finally {
          fs.closeSync(fd);
        }
        return new Response(chunk, {
          status: 206,
          headers: {
            "Content-Type": mime,
            "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(chunkLen),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          },
        });
      }
    }
  }

  const buf = fs.readFileSync(absPath);
  c.header("Content-Type", mime);
  c.header("Accept-Ranges", "bytes");
  c.header("Content-Length", String(buf.length));
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cache-Control", "no-store");
  if (ext === ".html" || ext === ".htm") {
    c.header("Content-Security-Policy", "sandbox allow-scripts allow-forms");
  }
  return c.body(buf);
});

app.post("/api/artifacts/reveal", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { path?: string };
  let rawPath = String(body.path || "").trim();
  if (!rawPath) return c.json({ error: "path is required" }, 400);

  if (/^file:\/\//i.test(rawPath)) {
    rawPath = decodeFileUriToLocalPath(rawPath);
  }

  let target = rawPath;
  const uploadMatch = target.match(/\/api\/uploads\/([^/?#]+)$/);
  if (uploadMatch) {
    const resolvedUpload = kernel.resolveUploadPath(decodeURIComponent(uploadMatch[1]));
    if (!resolvedUpload) {
      return c.json({ error: `上传附件不存在：${rawPath}` }, 404);
    }
    target = resolvedUpload;
  } else if (target === "~" || target.startsWith("~/")) {
    target = path.resolve(os.homedir(), target.slice(2));
  } else if (path.isAbsolute(target)) {
    target = path.resolve(target);
  } else {
    const bases = [
      kernel.getConfig().sopHubDir,
      prototypeRoot,
      defaultDataDir,
    ].filter((b): b is string => Boolean(b));
    let matched = path.resolve(bases[0] || prototypeRoot, target);
    for (const b of bases) {
      const candidate = path.resolve(b, target);
      if (fs.existsSync(candidate)) {
        matched = candidate;
        break;
      }
    }
    target = matched;
  }

  let revealTarget = target;
  let openedParentFallback = false;
  if (!fs.existsSync(revealTarget)) {
    openedParentFallback = true;
    const rootDir = path.parse(target).root;
    let cursor = path.dirname(target);
    let found = "";
    while (cursor && cursor !== rootDir) {
      if (fs.existsSync(cursor)) {
        found = cursor;
        break;
      }
      const next = path.dirname(cursor);
      if (next === cursor) break;
      cursor = next;
    }
    if (!found) {
      return c.json({ error: `路径不存在：${target}` }, 404);
    }
    revealTarget = found;
  }

  try {
    revealTarget = fs.realpathSync(revealTarget);
  } catch {
    // keep resolved path if realpath fails
  }

  const isDir = fs.statSync(revealTarget).isDirectory();
  const revealAsFolder = isDir && !isMacOSPackagePath(revealTarget);
  const cmd =
    process.platform === "darwin"
      ? { bin: "open", args: revealAsFolder ? [revealTarget] : ["-R", revealTarget] }
      : process.platform === "win32"
        ? { bin: "explorer", args: revealAsFolder ? [revealTarget] : [`/select,${revealTarget}`] }
        : { bin: "xdg-open", args: [revealAsFolder ? revealTarget : path.dirname(revealTarget)] };

  const execError = await new Promise<(Error & { code?: string | number }) | null>((resolve) => {
    execFile(cmd.bin, cmd.args, { windowsHide: false }, (err) => resolve(err || null));
  });
  // Windows explorer.exe frequently exits with code 1 even after successfully opening the folder/selection
  const isBenignWinExplorerExit =
    process.platform === "win32" &&
    execError &&
    execError.code === 1;
  if (execError && !isBenignWinExplorerExit) {
    return c.json({ error: `无法打开文件夹：${execError.message}` }, 500);
  }
  return c.json({ ok: true, revealedPath: revealTarget, openedParentFallback });
});

// ==================== Archive DB (`chat.db`) & Timestamped Dataset ====================

app.get("/api/archive/stats", (c) => {
  return c.json({ stats: kernel.getArchiveStats() });
});

app.get("/api/archive/deleted", (c) => {
  const beforeTsRaw = c.req.query("beforeTs");
  const limitRaw = Number(c.req.query("limit") || 50);
  const beforeTs = beforeTsRaw !== undefined && beforeTsRaw !== "" ? Number(beforeTsRaw) : undefined;
  const page = kernel.listRecoverableTrashPaged({
    beforeTs: beforeTs !== undefined && Number.isFinite(beforeTs) ? beforeTs : undefined,
    limit: Number.isFinite(limitRaw) ? limitRaw : 50,
  });
  return c.json(page);
});

app.post("/api/archive/rooms/:id/restore", (c) => {
  const roomId = c.req.param("id");
  const res = kernel.restoreRoom(roomId);
  if (!res.room) return c.json({ error: "Deleted room not found" }, 404);
  emitRoomUpdated(res.room);
  const trashPage = kernel.listRecoverableTrashPaged({ limit: 50 });
  return c.json({
    ...res,
    ...trashPage,
    stats: kernel.getArchiveStats(),
  });
});

app.delete("/api/archive/rooms/:id", (c) => {
  const roomId = c.req.param("id");
  terminateRoomBackgroundWork(roomId, "room_purged", { force: true, clearSessionGrants: true });
  const res = kernel.purgeRoom(roomId);
  if (!res.purged) return c.json({ error: "Room not found" }, 404);
  const trashPage = kernel.listRecoverableTrashPaged({ limit: 50 });
  return c.json({
    purged: res.purged,
    ...trashPage,
    stats: kernel.getArchiveStats(),
  });
});

app.post("/api/archive/trash/purge-batch", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const purgeAll = Boolean(body?.purgeAll);
  const rawIds = Array.isArray(body?.roomIds)
    ? body.roomIds.filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0)
    : [];

  let purgedCount = 0;
  if (purgeAll) {
    // Drain all recoverable trash pages cleanly (handles >50 items without client pagination limits)
    let guard = 0;
    while (guard < 200) {
      guard += 1;
      const page = kernel.listRecoverableTrashPaged({ limit: 200 });
      if (!page.deletedRooms.length) break;
      let progressed = false;
      for (const item of page.deletedRooms) {
        terminateRoomBackgroundWork(item.id, "room_purged", {
          force: true,
          clearSessionGrants: true,
        });
        const res = kernel.purgeRoom(item.id);
        if (res.purged) {
          purgedCount += 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  } else {
    for (const roomId of rawIds) {
      terminateRoomBackgroundWork(roomId, "room_purged", {
        force: true,
        clearSessionGrants: true,
      });
      const res = kernel.purgeRoom(roomId);
      if (res.purged) purgedCount += 1;
    }
  }

  const trashPage = kernel.listRecoverableTrashPaged({ limit: 50 });
  return c.json({
    purgedCount,
    ...trashPage,
    stats: kernel.getArchiveStats(),
  });
});

app.post("/api/archive/clear-all-chats", (c) => {
  let clearedCount = 0;

  // 1. Clear active group chats first so packed temporary squad sub-rooms are safely unlinked/archived
  const activeGroups = kernel.listRooms().filter((r) => r.kind === "group" && !r.archived);
  for (const room of activeGroups) {
    terminateRoomBackgroundWork(room.id, "room_cleared", {
      force: true,
      clearSessionGrants: true,
    });
    const res = kernel.clearRoomChat(room.id);
    if (res.cleared) {
      clearedCount += 1;
      if (res.room) emitRoomUpdated(res.room);
      else emitRoomDeleted(room.id);
    }
  }

  // 2. Clear remaining active direct chats (preserves saved Contacts & moves history to Trash)
  const activeDirects = kernel.listRooms().filter((r) => r.kind === "direct" && !r.archived);
  for (const room of activeDirects) {
    terminateRoomBackgroundWork(room.id, "room_cleared", {
      force: true,
      clearSessionGrants: true,
    });
    const res = kernel.clearRoomChat(room.id);
    if (res.cleared) {
      clearedCount += 1;
      if (res.room) emitRoomUpdated(res.room);
      else emitRoomDeleted(room.id);
    }
  }

  const trashPage = kernel.listRecoverableTrashPaged({ limit: 50 });
  return c.json({
    clearedCount,
    rooms: kernel.listRooms(),
    personas: kernel.listPersonas(),
    ...trashPage,
    stats: kernel.getArchiveStats(),
  });
});

app.get("/api/archive/export", (c) => {
  const snapshot = kernel.exportChatArchive();
  c.header("Content-Disposition", `attachment; filename="chat-archive-${new Date().toISOString().slice(0, 10)}.json"`);
  return c.json(snapshot);
});

app.get("/api/dataset/query", (c) => {
  const query = c.req.query("q") || undefined;
  const roomId = c.req.query("roomId") || undefined;
  const since = c.req.query("since") || undefined;
  const until = c.req.query("until") || undefined;
  const beforeTsRaw = c.req.query("beforeTs");
  const beforeId = c.req.query("beforeId") || undefined;
  const windowHoursRaw = c.req.query("windowHours");
  const limitRaw = Number(c.req.query("limit") || 50);
  const incRaw = c.req.query("includeDeleted");
  const includeDeleted = incRaw === undefined ? true : incRaw !== "0" && incRaw !== "false";

  const beforeTs = beforeTsRaw !== undefined && beforeTsRaw !== "" ? Number(beforeTsRaw) : undefined;
  const windowHours =
    windowHoursRaw !== undefined && windowHoursRaw !== "" ? Number(windowHoursRaw) : 24;

  const page = kernel.queryChatDatasetPaged({
    query,
    roomId,
    since,
    until,
    beforeTs: beforeTs !== undefined && Number.isFinite(beforeTs) ? beforeTs : undefined,
    beforeId,
    windowHours: Number.isFinite(windowHours) ? windowHours : 24,
    limit: Number.isFinite(limitRaw) ? limitRaw : 50,
    includeDeleted,
  });
  return c.json({ ...page, count: page.records.length });
});

// ==================== Chats (Direct Persona Chats & Groups) ====================

app.get("/api/rooms", (c) => listRoomsResponse(c, kernel, publicRoom));

app.post("/api/rooms", async (c) => {
  const body = await c.req.json();
  const room = kernel.createRoom({
    name: String(body.name || "新建群聊"),
    description: body.description ? String(body.description) : undefined,
    icon: body.icon ? String(body.icon) : undefined,
    goal: body.goal ? String(body.goal) : undefined,
    activeSopName: body.activeSopName ? String(body.activeSopName) : undefined,
    authState: {
      preset: engine.authManager.getPolicy().preset,
      autoBindFocusDir: true,
      updatedAt: new Date().toISOString(),
    },
  });
  emitRoomUpdated(room);
  return c.json({ room }, 201);
});

app.post("/api/groups", async (c) => {
  const body = await c.req.json();
  const personaIds = Array.isArray(body.personaIds) ? body.personaIds.map(String) : [];
  try {
    const room = kernel.createGroupFromPersonas({
      name: typeof body.name === "string" ? body.name : undefined,
      icon: typeof body.icon === "string" ? body.icon : undefined,
      goal: typeof body.goal === "string" ? body.goal : undefined,
      leadPersonaId: typeof body.leadPersonaId === "string" ? body.leadPersonaId : undefined,
      personaIds,
      authState: {
        preset: engine.authManager.getPolicy().preset,
        autoBindFocusDir: true,
        updatedAt: new Date().toISOString(),
      },
    });
    emitRoomUpdated(room);
    return c.json({ room, rooms: kernel.listRooms() }, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get("/api/rooms/active-turns", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({
    runningRoomIds: activeTurnHub.listRunningRoomIds(),
    recentlyFinishedRoomIds: activeTurnHub.listRecentlyFinishedRoomIds(),
    statuses: activeTurnHub.listActiveTurnStatuses(),
  });
});

app.get("/api/rooms/turn-events", (c) => {
  c.header("Content-Type", "text/event-stream; charset=utf-8");
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("Connection", "keep-alive");
  c.header("X-Accel-Buffering", "no");

  return streamSSE(c, async (stream) => {
    let writeChain = Promise.resolve();
    let closed = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    let unsubscribe: (() => void) | null = null;
    let unsubSchedules: (() => void) | null = null;
    let unsubScheduleTriggered: (() => void) | null = null;
    let unsubPluginOpenPane: (() => void) | null = null;
    let unsubRoomUpdated: (() => void) | null = null;
    let unsubRoomDeleted: (() => void) | null = null;
    let unsubRoomMessagesUpdated: (() => void) | null = null;
    let unsubAuthEvents: (() => void) | null = null;
    let unsubTrafficLight: (() => void) | null = null;
    const closeSubscriber = () => {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
      unsubSchedules?.();
      unsubSchedules = null;
      unsubScheduleTriggered?.();
      unsubScheduleTriggered = null;
      unsubPluginOpenPane?.();
      unsubPluginOpenPane = null;
      unsubRoomUpdated?.();
      unsubRoomUpdated = null;
      unsubRoomDeleted?.();
      unsubRoomDeleted = null;
      unsubRoomMessagesUpdated?.();
      unsubRoomMessagesUpdated = null;
      unsubAuthEvents?.();
      unsubAuthEvents = null;
      unsubTrafficLight?.();
      unsubTrafficLight = null;
      resolveDone();
    };

    const enqueue = (fn: () => Promise<unknown>) => {
      writeChain = writeChain
        .then(async () => {
          if (!closed) await fn();
        })
        .catch(() => {
          closeSubscriber();
        });
    };

    stream.onAbort(closeSubscriber);
    const reqSignal = c.req.raw.signal;
    if (reqSignal) {
      if (reqSignal.aborted) {
        closeSubscriber();
      } else {
        reqSignal.addEventListener("abort", closeSubscriber, { once: true });
      }
    }

    enqueue(() => stream.write(": connected\n\n"));
    enqueue(() =>
      stream.writeSSE({
        event: "turn_statuses_snapshot",
        data: JSON.stringify({
          type: "turn_statuses_snapshot",
          runningRoomIds: activeTurnHub.listRunningRoomIds(),
          recentlyFinishedRoomIds: activeTurnHub.listRecentlyFinishedRoomIds(),
          statuses: activeTurnHub.listActiveTurnStatuses(),
        }),
      }),
    );
    enqueue(() =>
      stream.writeSSE({
        event: "pending_approvals_snapshot",
        data: JSON.stringify({
          type: "pending_approvals_snapshot",
          pending: engine.authManager.listPending(),
        }),
      }),
    );
    enqueue(() =>
      stream.writeSSE({
        event: "traffic_light_updated",
        data: JSON.stringify({
          type: "traffic_light_updated",
          trafficLight: resourceGate.getSnapshot(),
        }),
      }),
    );

    const heartbeat = setInterval(() => {
      enqueue(() => stream.write(": ping\n\n"));
    }, 20_000);

    try {
      if (!closed) {
        unsubscribe = activeTurnHub.subscribeGlobalStatus((ev) => {
          enqueue(() =>
            stream.writeSSE({
              event: "turn_status",
              data: serializeRoomEvent(publicTurnEvent(ev)),
            }),
          );
        });
        unsubSchedules = kernel.onScheduledTasksChanged(() => {
          enqueue(() =>
            stream.writeSSE({
              event: "scheduler_updated",
              data: JSON.stringify({ type: "scheduler_updated", ts: Date.now() }),
            }),
          );
        });
        unsubScheduleTriggered = schedulerRunner.subscribeTriggered((ev) => {
          enqueue(() =>
            stream.writeSSE({
              event: "scheduler_triggered",
              data: JSON.stringify(ev),
            }),
          );
        });
        unsubPluginOpenPane = iosSimulatorPlugin.subscribeOpenPane((ev) => {
          enqueue(() =>
            stream.writeSSE({
              event: "plugin_open_pane",
              data: JSON.stringify({ type: "plugin_open_pane", ...ev, ts: Date.now() }),
            }),
          );
        });
        const onRoomUpdated = (room: VirtualRoom) => {
          enqueue(() =>
            stream.writeSSE({
              event: "room_updated",
              data: serializeRoomEvent({ type: "room_updated", room }),
            }),
          );
        };
        roomUpdateListeners.add(onRoomUpdated);
        unsubRoomUpdated = () => {
          roomUpdateListeners.delete(onRoomUpdated);
        };
        const onRoomDeleted = (roomId: string) => {
          enqueue(() =>
            stream.writeSSE({
              event: "room_deleted",
              data: JSON.stringify({ type: "room_deleted", roomId }),
            }),
          );
        };
        roomDeleteListeners.add(onRoomDeleted);
        unsubRoomDeleted = () => {
          roomDeleteListeners.delete(onRoomDeleted);
        };
        const onRoomMessagesUpdated = (ev: { roomId: string; room?: VirtualRoom }) => {
          enqueue(() =>
            stream.writeSSE({
              event: "room_messages_updated",
              data: serializeRoomEvent({ type: "room_messages_updated", ...ev }),
            }),
          );
        };
        roomMessagesUpdateListeners.add(onRoomMessagesUpdated);
        unsubRoomMessagesUpdated = () => {
          roomMessagesUpdateListeners.delete(onRoomMessagesUpdated);
        };
        unsubAuthEvents = engine.authManager.subscribe((ev) => {
          if (ev.type === "permission_request") {
            enqueue(() =>
              stream.writeSSE({
                event: "permission_request",
                data: JSON.stringify(ev),
              }),
            );
          } else if (ev.type === "permission_resolved") {
            enqueue(() =>
              stream.writeSSE({
                event: "permission_resolved",
                data: JSON.stringify(ev),
              }),
            );
          }
        });
        unsubTrafficLight = resourceGate.subscribe((snapshot) => {
          enqueue(() =>
            stream.writeSSE({
              event: "traffic_light_updated",
              data: JSON.stringify({
                type: "traffic_light_updated",
                trafficLight: snapshot,
              }),
            }),
          );
        });
        await donePromise;
      }
    } finally {
      clearInterval(heartbeat);
      unsubscribe?.();
      unsubscribe = null;
      unsubSchedules?.();
      unsubSchedules = null;
      unsubScheduleTriggered?.();
      unsubScheduleTriggered = null;
      unsubPluginOpenPane?.();
      unsubPluginOpenPane = null;
      unsubRoomUpdated?.();
      unsubRoomUpdated = null;
      unsubRoomDeleted?.();
      unsubRoomDeleted = null;
      unsubRoomMessagesUpdated?.();
      unsubRoomMessagesUpdated = null;
      unsubAuthEvents?.();
      unsubAuthEvents = null;
      unsubTrafficLight?.();
      unsubTrafficLight = null;
      if (reqSignal) {
        reqSignal.removeEventListener("abort", closeSubscriber);
      }
      await writeChain.catch(() => {});
    }
  });
});

// ==================== Backend-Authoritative Squad Pipelines (Zero-Refresh-Coupling) ====================

app.get("/api/squads/state", (c) => {
  return c.json(squadRunner.getStateSnapshot());
});

app.get("/api/squads/events", (c) => {
  c.header("Content-Type", "text/event-stream; charset=utf-8");
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("Connection", "keep-alive");
  c.header("X-Accel-Buffering", "no");

  return streamSSE(c, async (stream) => {
    let writeChain = Promise.resolve();
    let closed = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    let unsubscribe: (() => void) | null = null;
    let unsubSchedules: (() => void) | null = null;
    let unsubScheduleTriggered: (() => void) | null = null;
    let unsubPluginOpenPane: (() => void) | null = null;
    let unsubRoomUpdated: (() => void) | null = null;
    let unsubRoomDeleted: (() => void) | null = null;
    let unsubRoomMessagesUpdated: (() => void) | null = null;
    const closeSubscriber = () => {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
      unsubSchedules?.();
      unsubSchedules = null;
      unsubScheduleTriggered?.();
      unsubScheduleTriggered = null;
      unsubPluginOpenPane?.();
      unsubPluginOpenPane = null;
      unsubRoomUpdated?.();
      unsubRoomUpdated = null;
      unsubRoomDeleted?.();
      unsubRoomDeleted = null;
      unsubRoomMessagesUpdated?.();
      unsubRoomMessagesUpdated = null;
      resolveDone();
    };

    const enqueue = (fn: () => Promise<unknown>) => {
      writeChain = writeChain
        .then(async () => {
          if (!closed) await fn();
        })
        .catch(() => {
          closeSubscriber();
        });
    };

    stream.onAbort(closeSubscriber);
    const reqSignal = c.req.raw.signal;
    if (reqSignal) {
      if (reqSignal.aborted) {
        closeSubscriber();
      } else {
        reqSignal.addEventListener("abort", closeSubscriber, { once: true });
      }
    }

    enqueue(() => stream.write(": connected\n\n"));
    const snap = squadRunner.getStateSnapshot();
    enqueue(() =>
      stream.writeSSE({
        event: "squad_snapshot",
        data: JSON.stringify({
          type: "squad_snapshot",
          records: snap.records,
          liveFlows: snap.liveFlows,
        }),
      }),
    );

    const heartbeat = setInterval(() => {
      enqueue(() => stream.write(": ping\n\n"));
    }, 20_000);

    try {
      if (!closed) {
        unsubscribe = squadRunner.subscribe((ev) => {
          enqueue(() =>
            stream.writeSSE({
              event: ev.type,
              data: JSON.stringify(publicTurnEvent(ev)),
            }),
          );
        });
        await donePromise;
      }
    } finally {
      clearInterval(heartbeat);
      unsubscribe?.();
      unsubscribe = null;
      if (reqSignal) {
        reqSignal.removeEventListener("abort", closeSubscriber);
      }
      await writeChain.catch(() => {});
    }
  });
});

app.post("/api/squads/execute", async (c) => {
  const body = await c.req.json();
  try {
    const res = await squadRunner.executeDispatch({
      recordKey: String(body.recordKey || `squad_${Date.now().toString(36)}`),
      sourceRoomId: String(body.sourceRoomId || ""),
      originalUserMessage:
        typeof body.originalUserMessage === "string" ? body.originalUserMessage : undefined,
      hadEarlierDirectHistory: Boolean(body.hadEarlierDirectHistory),
      priorDirectExcerpts: Array.isArray(body.priorDirectExcerpts)
        ? body.priorDirectExcerpts
        : undefined,
      plan: body.plan,
      selectedDelegates: Array.isArray(body.selectedDelegates) ? body.selectedDelegates : [],
      selectedRemovals: Array.isArray(body.selectedRemovals) ? body.selectedRemovals : undefined,
      locale: normalizeAppLocale(body.locale),
    });
    return c.json(res);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post("/api/squads/resume", async (c) => {
  const body = await c.req.json();
  try {
    const res = await squadRunner.resumeFlow({
      recordKey: String(body.recordKey || ""),
      mode: body.mode === "skip_current" ? "skip_current" : "with_latest",
      locale: normalizeAppLocale(body.locale),
    });
    if (!res) {
      return c.json({ error: "Paused squad flow not found" }, 404);
    }
    return c.json(res);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post("/api/squads/stop", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const roomId = String(body.roomId || "");
  const source = body.source === "member" ? "member" : "group";
  if (!roomId) return c.json({ error: "roomId is required" }, 400);
  const res = await squadRunner.stopFlowByRoom(roomId, source, {
    reason: typeof body.reason === "string" ? body.reason : undefined,
    keepUserMessage: Boolean(body.keepUserMessage),
    wait: Boolean(body.wait),
    followUpText: typeof body.followUpText === "string" ? body.followUpText : undefined,
    locale: normalizeAppLocale(body.locale),
  });
  return c.json({ ...res, rooms: kernel.listRooms() });
});

app.post("/api/squads/abandon", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const groupRoomId = String(body.groupRoomId || "");
  if (!groupRoomId) return c.json({ error: "groupRoomId is required" }, 400);
  await squadRunner.abandonFlow(groupRoomId, normalizeAppLocale(body.locale));
  return c.json({ ok: true, rooms: kernel.listRooms() });
});

app.post("/api/squads/follow-up", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const groupRoomId = String(body.groupRoomId || "");
  const text = String(body.text || "").trim();
  if (!groupRoomId || !text) {
    return c.json({ error: "groupRoomId and text are required" }, 400);
  }
  const room = squadRunner.recordFollowUp(groupRoomId, text);
  return c.json({ room, rooms: kernel.listRooms() });
});

// ==================== Native Multi-Stage Workflow Runner (Phase 1) ====================

app.get("/api/workflows/profiles", (c) => {
  return c.json({ profiles: workflowRunner.getProfilesFile() });
});

app.get("/api/workflows/runs", (c) => {
  const projectRoomId = c.req.query("projectRoomId")?.trim() || undefined;
  return c.json(workflowRunner.listRuns(projectRoomId));
});

app.get("/api/workflows/runs/:runId", (c) => {
  const runId = c.req.param("runId");
  const run = workflowRunner.getRun(runId);
  if (!run) return c.json({ error: `Workflow run not found: ${runId}` }, 404);
  return c.json({ run });
});

app.post("/api/workflows/runs", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const projectRoomId = typeof body.projectRoomId === "string" ? body.projectRoomId.trim() : "";
  const projectRoot = typeof body.projectRoot === "string" ? body.projectRoot.trim() : "";
  const task = typeof body.task === "string" ? body.task.trim() : "";
  if (!projectRoomId || !projectRoot || !task) {
    return c.json({ error: "projectRoomId, projectRoot, and task are required" }, 400);
  }
  try {
    const run = await workflowRunner.startRun({
      projectRoomId,
      projectRoot,
      task,
      constraints: typeof body.constraints === "string" ? body.constraints : undefined,
      proposalId: typeof body.proposalId === "string" ? body.proposalId : undefined,
      profile: typeof body.profile === "string" ? body.profile : undefined,
      useWorktree: typeof body.useWorktree === "boolean" ? body.useWorktree : undefined,
      baseRef: typeof body.baseRef === "string" ? body.baseRef : undefined,
      maxRounds: typeof body.maxRounds === "number" ? body.maxRounds : undefined,
      gateMode: body.gateMode === "human" || body.gateMode === "bot-auto" ? body.gateMode : undefined,
      notificationMode:
        body.notificationMode === "quiet" || body.notificationMode === "verbose"
          ? body.notificationMode
          : undefined,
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

app.post("/api/workflows/runs/:runId/gate", async (c) => {
  const runId = c.req.param("runId");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const gateId = typeof body.gateId === "string" ? body.gateId.trim() : "";
  const choice = typeof body.choice === "string" ? (body.choice.trim() as WorkflowGateChoice) : ("" as WorkflowGateChoice);
  const decidedBy: WorkflowGateDecidedBy = body.decidedBy === "project-bot" ? "project-bot" : "human";
  const reason = typeof body.reason === "string" ? body.reason : undefined;
  const switchModel =
    body.switchModel && typeof body.switchModel === "object" && !Array.isArray(body.switchModel)
      ? (body.switchModel as WorkflowModelCandidate)
      : undefined;
  if (!gateId || !choice) {
    return c.json({ error: "gateId and choice are required" }, 400);
  }
  const res = await workflowRunner.answerGate({
    runId,
    gateId,
    choice,
    decidedBy,
    reason,
    switchModel,
  });
  return c.json(res, res.statusCode as 200);
});

app.post("/api/workflows/runs/:runId/pause", async (c) => {
  const runId = c.req.param("runId");
  let body: unknown;
  try {
    const text = await c.req.text();
    body = text ? JSON.parse(text) : {};
  } catch {
    return c.json({ ok: false, statusCode: 400, message: "暂停请求体必须是有效的 JSON 对象。" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ ok: false, statusCode: 400, message: "暂停请求体必须是 JSON 对象。" }, 400);
  }
  const reason = "reason" in body ? body.reason : undefined;
  if (reason !== undefined && typeof reason !== "string") {
    return c.json({ ok: false, statusCode: 400, message: "暂停请求体必须是对象，reason 必须是字符串。" }, 400);
  }
  const res = await workflowRunner.pauseRun(runId, reason);
  return c.json(res, res.statusCode as 200);
});

app.post("/api/workflows/runs/:runId/resume", async (c) => {
  const runId = c.req.param("runId");
  const res = await workflowRunner.resumeRun(runId);
  return c.json(res, res.statusCode as 200);
});

app.post("/api/workflows/runs/:runId/stop", async (c) => {
  const runId = c.req.param("runId");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const reason = typeof body.reason === "string" ? body.reason : undefined;
  const res = await workflowRunner.stopRun(runId, reason);
  return c.json({ ...res, rooms: kernel.listRooms() }, res.statusCode as 200);
});

app.post("/api/workflows/runs/:runId/finalize", async (c) => {
  const runId = c.req.param("runId");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = body.action;
  if (action !== "mark_done" && action !== "request_changes" && action !== "cleanup_worktrees") {
    return c.json(
      { ok: false, error: "action must be mark_done, request_changes, or cleanup_worktrees" },
      400,
    );
  }
  const res = await workflowRunner.finalizeRun({
    runId,
    action,
    instruction: typeof body.instruction === "string" ? body.instruction : undefined,
    force: Boolean(body.force),
  });
  return c.json({ ...res, rooms: kernel.listRooms() }, res.statusCode as 200);
});

app.post("/api/workflows/runs/:runId/longtasks", async (c) => {
  const runId = c.req.param("runId");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const stage = typeof body.stage === "string" ? (body.stage.trim() as WorkflowStageId) : "backend";
  const command = typeof body.command === "string" ? body.command : "";
  const res = await workflowRunner.launchLongTask({
    runId,
    stage,
    command,
    args: Array.isArray(body.args) ? body.args.map((a) => String(a)) : undefined,
    label: typeof body.label === "string" ? body.label : undefined,
    taskId: typeof body.taskId === "string" ? body.taskId : undefined,
    cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    forceDetached: typeof body.forceDetached === "boolean" ? body.forceDetached : undefined,
  });
  return c.json(res, res.statusCode as 200);
});

app.post("/api/workflows/runs/:runId/longtasks/:taskId/stop", async (c) => {
  const runId = c.req.param("runId");
  const taskId = c.req.param("taskId");
  const res = await workflowRunner.stopSingleLongTask(runId, taskId);
  return c.json(res, res.statusCode as 200);
});

app.get("/api/workflows/runs/:runId/longtasks", async (c) => {
  const runId = c.req.param("runId");
  const res = await workflowRunner.probeRunLongTasks(runId);
  return c.json(res, res.statusCode as 200);
});

app.get("/api/workflows/events", (c) => {
  const projectRoomId = c.req.query("projectRoomId")?.trim() || undefined;
  const lastEventIdRaw = c.req.header("Last-Event-ID") || c.req.query("lastEventId");
  const parsedLastId = lastEventIdRaw ? Number(lastEventIdRaw) : NaN;
  const hasLastEventId = Number.isFinite(parsedLastId);

  c.header("Content-Type", "text/event-stream; charset=utf-8");
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("Connection", "keep-alive");
  c.header("X-Accel-Buffering", "no");

  return streamSSE(c, async (stream) => {
    let writeChain = Promise.resolve();
    let closed = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    let unsubscribe: (() => void) | null = null;
    const closeSubscriber = () => {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
      resolveDone();
    };

    const enqueue = (fn: () => Promise<unknown>) => {
      writeChain = writeChain
        .then(async () => {
          if (!closed) await fn();
        })
        .catch(() => {
          closeSubscriber();
        });
    };

    stream.onAbort(closeSubscriber);
    const reqSignal = c.req.raw.signal;
    if (reqSignal) {
      if (reqSignal.aborted) {
        closeSubscriber();
      } else {
        reqSignal.addEventListener("abort", closeSubscriber, { once: true });
      }
    }

    enqueue(() => stream.write(": connected\n\n"));
    if (!hasLastEventId) {
      const snap = workflowRunner.listRuns(projectRoomId);
      enqueue(() =>
        stream.writeSSE({
          event: "workflow_snapshot",
          data: JSON.stringify({
            type: "workflow_snapshot",
            revision: snap.revision,
            runs: snap.runs,
          }),
        }),
      );
    }

    const heartbeat = setInterval(() => {
      enqueue(() => stream.write(": ping\n\n"));
    }, 20_000);

    try {
      if (!closed) {
        unsubscribe = workflowRunner.subscribe(
          (env) => {
            if (
              projectRoomId &&
              "projectRoomId" in env.event &&
              env.event.projectRoomId !== projectRoomId
            ) {
              return;
            }
            enqueue(() =>
              stream.writeSSE({
                id: String(env.id),
                event: env.event.type,
                data: JSON.stringify(env.event),
              }),
            );
          },
          hasLastEventId ? { lastEventId: parsedLastId, projectRoomId } : undefined,
        );
        await donePromise;
      }
    } finally {
      clearInterval(heartbeat);
      unsubscribe?.();
      unsubscribe = null;
      if (reqSignal) {
        reqSignal.removeEventListener("abort", closeSubscriber);
      }
      await writeChain.catch(() => {});
    }
  });
});

app.get("/api/rooms/:id", (c) => {
  const room = kernel.getRoom(c.req.param("id"));
  if (!room) return c.json({ error: "Room not found" }, 404);
  return c.json({ room: publicRoom(room) });
});

app.patch("/api/rooms/:id", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Invalid JSON object" }, 400);
  const existing = kernel.getRoom(roomId);
  if (!existing) return c.json({ error: "Room not found" }, 404);
  const selection = body.preferredLlm;
  let preferredLlm: VirtualRoom["preferredLlm"] | null;
  if (selection === null) preferredLlm = null;
  else if (selection !== undefined) {
    const mode = normalizeEngineMode(selection?.mode);
    const model = typeof selection?.model === "string" ? selection.model.trim() : "";
    if (mode !== selection?.mode || !model || model.length > 200) {
      return c.json({ error: "Invalid preferredLlm.mode or preferredLlm.model" }, 400);
    }
    const effort = selection.effort;
    if (effort !== undefined && effort !== null && (!isThinkingEffort(effort) || !effortSupported(mode, model, effort))) {
      return c.json({ error: "Invalid preferredLlm.effort" }, 400);
    }
    const previous = existing.preferredLlm && publicLlmSelection(existing.preferredLlm);
    preferredLlm = publicLlmSelection({ mode, model, effort: effort ?? undefined });
    if (effort === null) preferredLlm.effort = undefined;
    if (effort === undefined && preferredLlm.effort === undefined && previous?.mode === mode && previous.model === preferredLlm.model) {
      preferredLlm.effort = previous.effort;
    }
  }
  try {
    const room = kernel.updateRoom(roomId, {
      name: typeof body.name === "string" ? body.name : undefined,
      icon: typeof body.icon === "string" ? body.icon : undefined,
      description: typeof body.description === "string" ? body.description : undefined,
      goal: typeof body.goal === "string" ? body.goal : undefined,
      pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
      archived: typeof body.archived === "boolean" ? body.archived : undefined,
      preventSleep: typeof body.preventSleep === "boolean" ? body.preventSleep : undefined,
      sharedBrief: typeof body.sharedBrief === "string" ? body.sharedBrief : undefined,
      latestTopicSummary:
        typeof body.latestTopicSummary === "string" ? body.latestTopicSummary : undefined,
      primaryPersonaId:
        typeof body.primaryPersonaId === "string" ? body.primaryPersonaId : undefined,
      squadState:
        body.squadState === null
          ? null
          : body.squadState && typeof body.squadState === "object"
            ? body.squadState
            : undefined,
      preferredLlm,
    });
    if (body.archived === true) {
      terminateRoomBackgroundWork(roomId, "room_archived", { force: true });
    }
    if (body.preferredLlm !== undefined) {
      if (body.preferredLlm && typeof body.preferredLlm === "object" && body.preferredLlm.mode) {
        engine.resetChannelCooldown(normalizeEngineMode(String(body.preferredLlm.mode)));
      }
      void engine.maybeStopIdleManagedOllama();
    }
    sleepGuard.sync(
      typeof body.preventSleep === "boolean"
        ? { cancelPendingResetRoomIds: [roomId] }
        : undefined,
    );
    emitRoomUpdated(room);
    return c.json({ room: publicRoom(room), rooms: kernel.listRooms().map(publicRoom), personas: kernel.listPersonas() });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/rooms/:id/clear-chat", (c) => {
  const roomId = c.req.param("id");
  const res = kernel.clearRoomChat(roomId);
  if (!res.cleared) {
    return c.json({ error: "Room not found" }, 404);
  }
  terminateRoomBackgroundWork(roomId, "room_cleared", {
    force: true,
    clearSessionGrants: true,
  });
  if (res.room) emitRoomUpdated(res.room);
  else emitRoomDeleted(roomId);
  return c.json(res);
});

app.delete("/api/rooms/:id", (c) => {
  const roomId = c.req.param("id");
  const res = kernel.deleteRoom(roomId);
  if (!res.deleted) {
    return c.json({ error: "Room not found" }, 404);
  }
  terminateRoomBackgroundWork(roomId, "room_deleted", {
    force: true,
    clearSessionGrants: true,
  });
  emitRoomDeleted(roomId);
  return c.json(res);
});

app.post("/api/groups/:id/dissolve", (c) => {
  const groupId = c.req.param("id");
  try {
    const res = kernel.dissolveGroup(groupId);
    terminateRoomBackgroundWork(groupId, "group_dissolved", {
      force: true,
      clearSessionGrants: true,
    });
    emitRoomDeleted(groupId);
    for (const rid of res.releasedRoomIds || []) {
      const released = res.rooms.find((r) => r.id === rid);
      if (released) emitRoomUpdated(released);
    }
    return c.json({ ...res, personas: kernel.listPersonas() });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get("/api/groups/:id/member-rooms", (c) => {
  const groupId = c.req.param("id");
  try {
    const memberRooms = kernel.getGroupMemberDirectRooms(groupId);
    return c.json({ memberRooms, rooms: kernel.listRooms() });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/groups/:id/review/stream", async (c) => {
  const groupId = c.req.param("id");
  const body = await c.req.json();
  const topic = String(body.topic || "").trim();
  const locale = normalizeAppLocale(body.locale ?? body.language);
  const clientRunId = typeof body.runId === "string" ? body.runId : undefined;
  const disabledContextPlugins = Array.isArray(body.disabledContextPlugins)
    ? body.disabledContextPlugins.filter((x: unknown): x is string => typeof x === "string")
    : undefined;
  const initialAuthPreset =
    body.authPreset === "readonly" ||
    body.authPreset === "workspace" ||
    body.authPreset === "full-auto"
      ? body.authPreset
      : undefined;
  const memberPersonaIds = Array.isArray(body.memberPersonaIds)
    ? body.memberPersonaIds.map(String)
    : undefined;
  const memberFocusById =
    body.memberFocusById && typeof body.memberFocusById === "object"
      ? Object.fromEntries(
          Object.entries(body.memberFocusById as Record<string, unknown>)
            .filter(([, v]) => typeof v === "string" && v.trim())
            .map(([k, v]) => [String(k), String(v).trim()]),
        )
      : undefined;
  const leadPersonaId =
    typeof body.leadPersonaId === "string" && body.leadPersonaId.trim()
      ? body.leadPersonaId.trim()
      : undefined;
  const skipTopicMessage = Boolean(body.skipTopicMessage);
  if (!topic) return c.json({ error: "Review topic is required" }, 400);

  const group = kernel.getRoom(groupId);
  if (!group || group.kind !== "group") {
    return c.json({ error: "目标不是有效的群聊" }, 404);
  }

  const existingRun = activeTurnHub.getRunningRun(groupId);
  if (existingRun) {
    engine.abortRoomTurn(groupId, "superseded_by_new_turn");
    activeTurnHub.forceAbortRoom(groupId);
  }

  const selectedMembers =
    memberPersonaIds && memberPersonaIds.length > 0
      ? group.personas.filter((p) => memberPersonaIds.includes(p.id))
      : group.personas;

  const activeModel = engine.getActiveModelInfo().model;
  const run = activeTurnHub.createRun(groupId, topic, undefined, activeModel, {
    kind: "group_review",
    runId: clientRunId,
    initialReview: {
      reviewId: `pending_${Date.now()}`,
      topic,
      members: selectedMembers.map((p) => {
        const focus = memberFocusById?.[p.id];
        return {
          personaId: p.id,
          name: p.name,
          avatar: p.avatar,
          role: p.role,
          ...(focus ? { focus } : {}),
          status: "waiting",
          text: "",
        };
      }),
    },
  });
  activeTurnHub.syncRoom(group);

  return streamAttachedRunResponse(c, run, {
    kickoff: () => {
      void engine
        .runGroupReview(groupId, topic, (ev) => activeTurnHub.pushEvent(run, ev), {
          memberPersonaIds,
          memberFocusById,
          leadPersonaId,
          skipTopicMessage,
          locale,
          signal: run.abortController.signal,
        })
        .catch((err) => {
          activeTurnHub.failRun(run, (err as Error).message || "群交叉审核失败");
        });
    },
  });
});

app.get("/api/rooms/:id/segments", (c) => {
  const roomId = c.req.param("id");
  try {
    const bookmarks = kernel.listSegmentBookmarks(roomId);
    return c.json({ bookmarks });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

/**
 * Drag-and-drop or explicit add member:
 * Adds an existing Persona into a group, OR merges two direct chats into a new Group!
 */
app.post("/api/rooms/:id/members", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  const personaId = String(body.personaId || "").trim();
  if (!personaId) return c.json({ error: "personaId is required" }, 400);
  try {
    const res = kernel.addOrMergePersonaIntoRoom(roomId, personaId);
    emitRoomUpdated(res.room);
    return c.json({
      ...res,
      rooms: kernel.listRooms(),
    });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.delete("/api/rooms/:id/members/:personaId", (c) => {
  const roomId = c.req.param("id");
  const personaId = c.req.param("personaId");
  try {
    const room = kernel.removePersonaFromGroup(roomId, personaId);
    emitRoomUpdated(room);
    return c.json({ room, rooms: kernel.listRooms() });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

// ==================== Draft Mode & Streaming Chat ====================

function normalizeIncomingAttachments(raw: unknown): ChatAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ChatAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (!obj.id || !obj.name) continue;
    const rawKind = String(obj.kind || "file");
    const kind: ChatAttachment["kind"] =
      rawKind === "image" ? "image" : rawKind === "folder" ? "folder" : "file";
    const localPath =
      typeof obj.localPath === "string" && obj.localPath.trim()
        ? obj.localPath.trim()
        : undefined;
    out.push({
      id: String(obj.id),
      name: String(obj.name),
      mimeType: String(obj.mimeType || (kind === "folder" ? "inode/directory" : "application/octet-stream")),
      size: Number(obj.size || 0),
      kind,
      url: typeof obj.url === "string" ? obj.url : undefined,
      storageName: typeof obj.storageName === "string" ? obj.storageName : undefined,
      localPath,
      textExcerpt: typeof obj.textExcerpt === "string" ? obj.textExcerpt : undefined,
    });
  }
  return out.length > 0 ? out : undefined;
}

app.post("/api/chats/draft/messages/stream", async (c) => {
  const body = await c.req.json();
  const attachments = normalizeIncomingAttachments(body.attachments);
  const locale = normalizeAppLocale(body.locale ?? body.language);
  const clientRunId = typeof body.runId === "string" ? body.runId : undefined;
  const disabledContextPlugins = Array.isArray(body.disabledContextPlugins)
    ? body.disabledContextPlugins.filter((x: unknown): x is string => typeof x === "string")
    : undefined;
  const initialAuthPreset =
    body.authPreset === "readonly" ||
    body.authPreset === "workspace" ||
    body.authPreset === "full-auto"
      ? body.authPreset
      : undefined;
  const rawText = String(body.text || "").trim();
  const text =
    rawText ||
    (attachments
      ? locale === "zh-CN"
        ? `发送了 ${attachments.length} 个附件`
        : `Sent ${attachments.length} attachment(s)`
      : "");
  if (!text) return c.json({ error: "Message text or attachment is required" }, 400);

  const activeModel = engine.getActiveModelInfo().model;
  const run = activeTurnHub.createRun(null, text, attachments, activeModel, {
    runId: clientRunId,
  });
  return streamAttachedRunResponse(c, run, {
    kickoff: () => {
      void engine
        .sendDraftMessage(text, (ev) => activeTurnHub.pushEvent(run, ev), {
          attachments,
          locale,
          disabledContextPlugins,
          initialAuthPreset,
          signal: run.abortController.signal,
        })
        .catch((err) => {
          activeTurnHub.failRun(run, (err as Error).message || "Failed to send message");
        });
    },
  });
});

app.get("/api/rooms/:id/active-turn/stream", (c) => {
  const roomId = c.req.param("id");
  const run = activeTurnHub.getRunningRun(roomId);
  if (!run) {
    const recent = activeTurnHub.getRecentFinishedRun(roomId);
    c.header("Content-Type", "text/event-stream; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: "turn_idle",
        data: JSON.stringify({
          type: "turn_idle",
          roomId,
          recentlyFinishedAt: recent?.finishedAt ?? null,
          lastStatus: recent?.status ?? null,
        }),
      });
    });
  }
  return streamAttachedRunResponse(c, run, { emitSnapshotFirst: true });
});

app.post("/api/rooms/:id/summary", async (c) => {
  const roomId = c.req.param("id");
  let scope: "room_only" | "group_with_members" | undefined;
  let memberPersonaIds: string[] | undefined;
  let forceRefresh = false;
  let mode: "auto" | "fast" | undefined;

  try {
    const raw = await c.req.text();
    if (raw.trim()) {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if (body.scope === "group_with_members" || body.scope === "room_only") {
        scope = body.scope;
      }
      if (Array.isArray(body.memberPersonaIds)) {
        memberPersonaIds = body.memberPersonaIds.map(String).filter(Boolean);
      }
      if (typeof body.forceRefresh === "boolean") {
        forceRefresh = body.forceRefresh;
      }
      if (body.mode === "fast" || body.mode === "auto") {
        mode = body.mode;
      }
    }
  } catch {
    // Allow empty or non-JSON body for backward compatibility
  }

  try {
    const summary = await engine.generateSummaryBaton(roomId, {
      scope,
      memberPersonaIds,
      forceRefresh,
      mode,
      signal: c.req.raw.signal,
    });
    return c.json({ summary });
  } catch (err) {
    if (c.req.raw.signal?.aborted || (err as Error)?.name === "AbortError") {
      return c.json({ error: "摘要生成已取消" }, 408);
    }
    const msg = (err as Error).message || "生成摘要失败";
    const status = /not found/i.test(msg) ? 404 : 500;
    return c.json({ error: msg }, status);
  }
});

app.get("/api/rooms/:id/messages", (c) => {
  c.header("Cache-Control", "no-store");
  const roomId = c.req.param("id");
  const segmentId = c.req.query("segmentId") || undefined;
  const beforeTsRaw = c.req.query("beforeTs");
  const beforeId = c.req.query("beforeId") || undefined;
  const limitRaw = c.req.query("limit");
  const windowHoursRaw = c.req.query("windowHours");
  try {
    if (segmentId) {
      return c.json(kernel.getSegmentMessages(roomId, segmentId));
    }
    const beforeTs = beforeTsRaw !== undefined && beforeTsRaw !== "" ? Number(beforeTsRaw) : undefined;
    const limit = limitRaw !== undefined && limitRaw !== "" ? Number(limitRaw) : 50;
    const windowHours =
      windowHoursRaw !== undefined && windowHoursRaw !== "" ? Number(windowHoursRaw) : undefined;
    return c.json(
      kernel.getRoomMessagesWindow(roomId, {
        beforeTs: beforeTs !== undefined && Number.isFinite(beforeTs) ? beforeTs : undefined,
        beforeId,
        limit: Number.isFinite(limit) ? limit : 50,
        windowHours:
          windowHours !== undefined && Number.isFinite(windowHours) && windowHours > 0
            ? windowHours
            : undefined,
      }),
    );
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/rooms/:id/messages/record", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  const role = body.role === "user" || body.role === "assistant" || body.role === "system" ? body.role : null;
  const content = String(body.content || "").trim();
  const personaId = typeof body.personaId === "string" ? body.personaId : undefined;
  const meta = body.meta && typeof body.meta === "object" ? (body.meta as Record<string, unknown>) : undefined;
  if (!role || !content) {
    return c.json({ error: "Valid role and content are required" }, 400);
  }
  try {
    const res = kernel.recordRoomMessage(roomId, { role, content, personaId, meta });
    return c.json({ ...res, rooms: kernel.listRooms() });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post("/api/rooms/:id/messages", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  const attachments = normalizeIncomingAttachments(body.attachments);
  const locale = normalizeAppLocale(body.locale ?? body.language);
  const rawText = String(body.text || "").trim();
  const text =
    rawText ||
    (attachments
      ? locale === "zh-CN"
        ? `发送了 ${attachments.length} 个附件`
        : `Sent ${attachments.length} attachment(s)`
      : "");
  const personaId = typeof body.personaId === "string" ? body.personaId : undefined;
  const groupContextId = typeof body.groupContextId === "string" ? body.groupContextId : undefined;
  const autoHostIfUnspecified = Boolean(body.autoHostIfUnspecified);
  const skipPersistUserMessage = Boolean(body.skipPersistUserMessage);
  if (!text) return c.json({ error: "Message text or attachment is required" }, 400);
  try {
    const result = await engine.sendMessage(roomId, text, undefined, {
      personaId,
      groupContextId,
      attachments,
      autoHostIfUnspecified,
      locale,
      skipPersistUserMessage,
      origin: "user",
    });
    return c.json(result);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.post("/api/rooms/:id/messages/stream", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  const attachments = normalizeIncomingAttachments(body.attachments);
  const locale = normalizeAppLocale(body.locale ?? body.language);
  const rawText = String(body.text || "").trim();
  const text =
    rawText ||
    (attachments
      ? locale === "zh-CN"
        ? `发送了 ${attachments.length} 个附件`
        : `Sent ${attachments.length} attachment(s)`
      : "");
  const personaId = typeof body.personaId === "string" ? body.personaId : undefined;
  const groupContextId = typeof body.groupContextId === "string" ? body.groupContextId : undefined;
  const autoHostIfUnspecified = Boolean(body.autoHostIfUnspecified);
  const skipPersistUserMessage = Boolean(body.skipPersistUserMessage);
  const steerContinuation = Boolean(body.steerContinuation);
  if (!text) return c.json({ error: "Message text or attachment is required" }, 400);

  const existingRun = activeTurnHub.getRunningRun(roomId);
  if (
    existingRun &&
    existingRun.kind === "chat" &&
    existingRun.userText === text &&
    !attachments?.length &&
    !steerContinuation &&
    Date.now() - existingRun.startedAt < 8_000
  ) {
    // Deduplicate accidental rapid double-submit / retry by re-attaching to the active in-flight turn
    return streamAttachedRunResponse(c, existingRun, { emitSnapshotFirst: true });
  }
  if (existingRun) {
    // Superseded by a new message in the same room: cleanly abort the previous run and await
    // checkpoint persistence so Turn 2 never races with Turn 1 cleanup.
    const abortReason = steerContinuation ? "user_append_steer" : "superseded_by_new_turn";
    engine.abortRoomTurn(roomId, abortReason, { keepUserMessage: steerContinuation });
    activeTurnHub.abortRun(existingRun.runId, abortReason);
    const settled = await activeTurnHub.waitForRoomSettlement(roomId, 4000);
    if (!settled) {
      activeTurnHub.forceAbortRoom(roomId);
    }
  }

  const clientRunId = typeof body.runId === "string" ? body.runId : undefined;
  const disabledContextPlugins = Array.isArray(body.disabledContextPlugins)
    ? body.disabledContextPlugins.filter((x: unknown): x is string => typeof x === "string")
    : undefined;
  const initialAuthPreset =
    body.authPreset === "readonly" ||
    body.authPreset === "workspace" ||
    body.authPreset === "full-auto"
      ? body.authPreset
      : undefined;
  const activeModel = engine.getActiveModelInfo().model;
  const run = activeTurnHub.createRun(roomId, text, attachments, activeModel, {
    runId: clientRunId,
  });
  return streamAttachedRunResponse(c, run, {
    kickoff: () => {
      void engine
        .sendMessage(roomId, text, (ev) => activeTurnHub.pushEvent(run, ev), {
          personaId,
          groupContextId,
          attachments,
          autoHostIfUnspecified,
          locale,
          disabledContextPlugins,
          skipPersistUserMessage,
          steerContinuation,
          origin: "user",
          signal: run.abortController.signal,
        })
        .catch((err) => {
          activeTurnHub.failRun(run, (err as Error).message || "Failed to send message");
        })
        .finally(() => {
          activeTurnHub.markRunSettled(run);
        });
    },
  });
});

// ==================== AI Execution Control: Stop / Rewind / Undo Rewind ====================

app.post("/api/runs/:runId/abort", (c) => {
  const runId = c.req.param("runId");
  const hubRes = activeTurnHub.abortRun(runId, "user_aborted");
  const roomAborted = hubRes.roomId ? engine.abortRoomTurn(hubRes.roomId, "user_aborted") : false;
  return c.json({
    ok: true,
    aborted: hubRes.aborted || roomAborted,
    runId,
    roomId: hubRes.roomId,
  });
});

app.post("/api/rooms/:id/abort", async (c) => {
  const roomId = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as {
    reason?: unknown;
    keepUserMessage?: unknown;
    wait?: unknown;
  };
  const reason =
    typeof body?.reason === "string" && body.reason.trim()
      ? body.reason.trim()
      : "user_aborted";
  const keepUserMessage = Boolean(body?.keepUserMessage || reason === "user_append_steer");
  const wait = Boolean(body?.wait);
  const activeRun = activeTurnHub.getRunningRun(roomId);
  // Register keepUserMessage option in engine BEFORE activeTurnHub fires run.abortController.abort()
  const engineAborted = engine.abortRoomTurn(roomId, reason, { keepUserMessage });
  const runAborted = activeRun ? activeTurnHub.abortRun(activeRun.runId, reason).aborted : false;
  const aborted = engineAborted || runAborted;
  let settled = true;
  if (wait && activeRun) {
    settled = await activeTurnHub.waitForRoomSettlement(roomId, 4000);
  }
  return c.json({ ok: true, aborted, settled, roomId });
});

app.get("/api/rooms/:id/rewind/preview", (c) => {
  const roomId = c.req.param("id");
  const messageId = String(c.req.query("messageId") || "").trim();
  const mode = c.req.query("mode") === "before" ? "before" : "after";
  if (!messageId) {
    return c.json({ error: "messageId is required" }, 400);
  }
  try {
    const preview = kernel.previewRewindToMessage(roomId, messageId, mode);
    return c.json({ preview });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post("/api/rooms/:id/rewind", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  const messageId = String(body.messageId || "").trim();
  const mode = body.mode === "before" ? "before" : "after";
  const revertPaths = Array.isArray(body.revertPaths)
    ? body.revertPaths.filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0)
    : undefined;
  if (!messageId) {
    return c.json({ error: "messageId is required" }, 400);
  }
  // Halt and clear any active/paused squad flow & foreground turn before rewinding
  // so stale future steps or breakpoint confirmation trays never linger over rewound history.
  await squadRunner.abandonFlow(roomId).catch(() => {});
  engine.abortRoomTurn(roomId, "room_rewound");
  activeTurnHub.forceAbortRoom(roomId);
  try {
    const rewind = kernel.rewindRoomToMessage(
      roomId,
      messageId,
      mode,
      revertPaths && revertPaths.length > 0 ? { revertPaths } : undefined,
    );
    // Always return the continuous multi-segment window (omitting segmentId) so rewinding
    // the first message(s) after a segment rollover never wipes earlier history off screen.
    const segment = kernel.getSegmentMessages(roomId);
    return c.json({
      rewind,
      segment,
      rooms: kernel.listRooms().map(publicRoom),
    });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post("/api/rooms/:id/rewind/undo", async (c) => {
  const roomId = c.req.param("id");
  let rewindId: string | undefined;
  try {
    const body = await c.req.json();
    if (typeof body?.rewindId === "string" && body.rewindId.trim()) {
      rewindId = body.rewindId.trim();
    }
  } catch {
    // empty body allowed
  }
  await squadRunner.abandonFlow(roomId).catch(() => {});
  engine.abortRoomTurn(roomId, "room_rewind_undone");
  activeTurnHub.forceAbortRoom(roomId);
  try {
    const undo = kernel.undoLastRewind(roomId, rewindId);
    const segment = kernel.getSegmentMessages(roomId);
    return c.json({
      undo,
      segment,
      rooms: kernel.listRooms().map(publicRoom),
    });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

// ==================== Diagnostics, Rollover, Personas, Trails, LLM ====================

app.get("/api/diagnostics/traces", (c) => {
  const limit = Number(c.req.query("limit") || 30);
  const resolvedLimit = Number.isFinite(limit) ? limit : 30;
  return c.json({
    traces: kernel.listTraces(resolvedLimit),
    toolErrors: kernel.listToolErrors(resolvedLimit),
  });
});

app.delete("/api/diagnostics/traces", (c) => {
  kernel.clearTraces();
  return c.json({ ok: true });
});

app.get("/api/diagnostics/processes", (c) => {
  const whitelist = engine.getVisibleRoomWhitelist();
  return c.json({
    whitelistRoomIds: Array.from(whitelist.keys()),
    activeTurnRoomIds: activeTurnHub.listRunningRoomIds(),
    pendingApprovalsCount: engine.authManager.listPending().length,
    processGuard: processGuard.getSnapshot(),
  });
});

app.post("/api/diagnostics/processes/reconcile", (c) => {
  const result = reconcileAllWithWhitelist("manual_diagnostics_reconcile");
  return c.json({
    ok: true,
    result,
    processGuard: processGuard.getSnapshot(),
  });
});

app.post("/api/runtime/trim-idle", (c) => {
  const disposedIdleDaemons = disposeIdleAgyAcpDaemons(false);
  return c.json({
    ok: true,
    disposedIdleDaemons,
    processGuard: processGuard.getSnapshot(),
  });
});

app.post("/api/runtime/user-activity", (c) => {
  if (!isLocalDesktopRequest(c)) {
    return c.json({ error: "Loopback only" }, 403);
  }
  const snapshot = sleepGuard.recordActivity();
  return c.json({ ok: true, sleepGuard: snapshot });
});

app.post("/api/runtime/system-wake", async (c) => {
  if (!isLocalDesktopRequest(c)) {
    return c.json({ error: "Loopback only" }, 403);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    isDisplayAsleep?: boolean;
    hidIdleSeconds?: number;
  };
  const isGenuineUserWake =
    body.isDisplayAsleep === false ||
    (typeof body.hidIdleSeconds === "number" &&
      Number.isFinite(body.hidIdleSeconds) &&
      body.hidIdleSeconds < 45);
  // DarkWake must never refresh idle sleep countdown; only sync existing scheduled work.
  const snapshot = isGenuineUserWake ? sleepGuard.recordActivity() : sleepGuard.sync();
  schedulerRunner.nudge();
  return c.json({
    ok: true,
    isGenuineUserWake,
    sleepGuard: snapshot,
  });
});

app.post("/api/rooms/:id/rollover", async (c) => {
  const roomId = c.req.param("id");
  let reason = "手动触发无感切段实验";
  try {
    const body = await c.req.json();
    if (body?.reason) reason = String(body.reason);
  } catch {
    // empty body allowed
  }
  try {
    const rawRollover = kernel.forceRollover(roomId, reason);
    const rollover = await engine.attachRolloverBatonIfEnabled(roomId, rawRollover);
    const room = kernel.getRoom(roomId);
    const segment = kernel.getSegmentMessages(roomId);
    return c.json({ rollover, room: room && publicRoom(room), segment });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/rooms/:id/personas", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  if (!body.name) return c.json({ error: "Persona name is required" }, 400);
  try {
    const persona = kernel.addPersona(roomId, {
      name: String(body.name),
      role: String(body.role || "群成员"),
      bio: body.bio ? String(body.bio) : undefined,
      systemPrompt: String(body.systemPrompt || ""),
      avatar: body.avatar ? String(body.avatar) : undefined,
      accentColor: body.accentColor ? String(body.accentColor) : undefined,
    });
    const room = kernel.getRoom(roomId);
    return c.json({ persona, room, rooms: kernel.listRooms(), personas: kernel.listPersonas() }, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/rooms/:id/active-persona", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  try {
    const room = kernel.setActivePersona(roomId, String(body.personaId || ""));
    return c.json({ room });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.patch("/api/rooms/:id/sop", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  try {
    const room = kernel.updateRunState(roomId, body);
    return c.json({ room });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post("/api/rooms/:id/assets", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json();
  try {
    const asset = kernel.registerAsset(roomId, {
      label: String(body.label || "逻辑资产"),
      location: String(body.location || ""),
      kind: body.kind || "note",
    });
    const room = kernel.getRoom(roomId);
    return c.json({ asset, room }, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get("/api/rooms/:id/search", (c) => {
  const roomId = c.req.param("id");
  const q = c.req.query("q") || "";
  try {
    const result = kernel.searchGlobalChatHistory(q, {
      roomId,
      limitRooms: 1,
      maxHitsPerRoom: 30,
    });
    const hits = kernel.searchChatHistory(roomId, q, 30);
    return c.json({ hits, parsed: result.parsed });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.get("/api/search/messages", (c) => {
  const q = c.req.query("q") || "";
  const roomId = c.req.query("roomId") || undefined;
  const limitRoomsRaw = Number(c.req.query("limitRooms"));
  const maxHitsPerRoomRaw = Number(c.req.query("maxHitsPerRoom"));
  const result = kernel.searchGlobalChatHistory(q, {
    roomId,
    limitRooms: Number.isFinite(limitRoomsRaw) && limitRoomsRaw > 0 ? limitRoomsRaw : 20,
    maxHitsPerRoom:
      Number.isFinite(maxHitsPerRoomRaw) && maxHitsPerRoomRaw > 0 ? maxHitsPerRoomRaw : 8,
  });
  return c.json(result);
});

app.get("/api/trails", (c) => {
  const q = c.req.query("q") || undefined;
  return c.json({ trails: kernel.smellTrails(q) });
});

// ==================== Scheduled Tasks (Timers & Cron) ====================

app.get("/api/schedules", (c) => {
  const roomId = c.req.query("roomId") || undefined;
  const statusParam = c.req.query("status") || undefined;
  const status =
    statusParam && ["active", "paused", "completed", "error"].includes(statusParam)
      ? (statusParam as "active" | "paused" | "completed" | "error")
      : undefined;
  return c.json({ tasks: kernel.listScheduledTasks({ roomId, status }) });
});

app.post("/api/schedules", async (c) => {
  try {
    const body = await c.req.json();
    const kindRaw = String(body.kind || "once").trim();
    const kind = (["once", "interval", "cron"].includes(kindRaw) ? kindRaw : "once") as
      | "once"
      | "interval"
      | "cron";
    const task = kernel.createScheduledTask({
      title: typeof body.title === "string" ? body.title : undefined,
      mode: body.mode === "notify" ? "notify" : "execute",
      roomId: String(body.roomId || ""),
      personaId: typeof body.personaId === "string" ? body.personaId : undefined,
      personaName: typeof body.personaName === "string" ? body.personaName : undefined,
      personaAvatar: typeof body.personaAvatar === "string" ? body.personaAvatar : undefined,
      prompt: String(body.prompt || ""),
      kind,
      runAt: typeof body.runAt === "string" ? body.runAt : undefined,
      delaySeconds:
        typeof body.delaySeconds === "number" && Number.isFinite(body.delaySeconds)
          ? body.delaySeconds
          : undefined,
      intervalSeconds:
        typeof body.intervalSeconds === "number" && Number.isFinite(body.intervalSeconds)
          ? body.intervalSeconds
          : undefined,
      cronExpr: typeof body.cronExpr === "string" ? body.cronExpr : undefined,
      maxRuns:
        typeof body.maxRuns === "number" && Number.isFinite(body.maxRuns)
          ? body.maxRuns
          : body.maxRuns === null
            ? null
            : undefined,
      createdBy: body.createdBy === "ai" ? "ai" : "user",
    });
    return c.json({ task }, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.patch("/api/schedules/:id", async (c) => {
  const id = c.req.param("id");
  try {
    const body = await c.req.json();
    const task = kernel.updateScheduledTask(id, {
      title: typeof body.title === "string" ? body.title : undefined,
      mode:
        body.mode === "notify" || body.mode === "execute"
          ? (body.mode as "notify" | "execute")
          : undefined,
      roomId: typeof body.roomId === "string" ? body.roomId : undefined,
      personaId: typeof body.personaId === "string" ? body.personaId : undefined,
      personaName: typeof body.personaName === "string" ? body.personaName : undefined,
      personaAvatar: typeof body.personaAvatar === "string" ? body.personaAvatar : undefined,
      prompt: typeof body.prompt === "string" ? body.prompt : undefined,
      kind:
        typeof body.kind === "string" && ["once", "interval", "cron"].includes(body.kind)
          ? (body.kind as "once" | "interval" | "cron")
          : undefined,
      runAt: typeof body.runAt === "string" ? body.runAt : undefined,
      delaySeconds:
        typeof body.delaySeconds === "number" && Number.isFinite(body.delaySeconds)
          ? body.delaySeconds
          : undefined,
      intervalSeconds:
        typeof body.intervalSeconds === "number" && Number.isFinite(body.intervalSeconds)
          ? body.intervalSeconds
          : undefined,
      cronExpr: typeof body.cronExpr === "string" ? body.cronExpr : undefined,
      status:
        typeof body.status === "string" &&
        ["active", "paused", "completed", "error"].includes(body.status)
          ? (body.status as "active" | "paused" | "completed" | "error")
          : undefined,
      maxRuns:
        typeof body.maxRuns === "number" && Number.isFinite(body.maxRuns)
          ? body.maxRuns
          : body.maxRuns === null
            ? null
            : undefined,
      viewed: typeof body.viewed === "boolean" ? body.viewed : undefined,
      viewedAt:
        typeof body.viewedAt === "string" || body.viewedAt === null
          ? body.viewedAt
          : undefined,
    });
    return c.json({ task });
  } catch (err) {
    const msg = (err as Error).message;
    return c.json({ error: msg }, msg.includes("not found") ? 404 : 400);
  }
});

app.post("/api/schedules/:id/run", async (c) => {
  const id = c.req.param("id");
  try {
    const res = await schedulerRunner.runTaskNow(id);
    return c.json(res);
  } catch (err) {
    const msg = (err as Error).message;
    return c.json({ error: msg }, msg.includes("not found") ? 404 : 400);
  }
});

app.delete("/api/schedules/completed", (c) => {
  const modeParam = c.req.query("mode");
  const mode =
    modeParam === "notify" || modeParam === "execute" ? modeParam : undefined;
  const removed = kernel.clearCompletedScheduledTasks(mode);
  return c.json({ ok: true, removed });
});

app.delete("/api/schedules/:id", (c) => {
  const id = c.req.param("id");
  schedulerRunner.cancelTask(id);
  const deleted = kernel.deleteScheduledTask(id);
  if (!deleted) return c.json({ error: "Scheduled task not found" }, 404);
  return c.json({ ok: true, id });
});

app.get("/api/hot-context", (c) => {
  return c.json({
    path: kernel.getHotContextPath(),
    defaultWorkDir: kernel.resolveDefaultWorkDir(),
    hotContext: kernel.getHotContext(),
  });
});

app.post("/api/hot-context/pin", async (c) => {
  const body = await c.req.json();
  const rootPath = String(body.root || body.path || "").trim();
  if (!rootPath) {
    return c.json({ error: "root path is required" }, 400);
  }
  const project = kernel.pinHotProject(
    rootPath,
    typeof body.label === "string" ? body.label.trim() : undefined,
    typeof body.topic === "string" ? body.topic.trim() : undefined,
  );
  return c.json({ project, hotContext: kernel.getHotContext() }, 201);
});

workspaceHost = createWorkspaceHost({
  kernel,
  engine,
  activeTurnHub,
  terminateRoomBackgroundWork,
  emitRoomUpdated,
  emitRoomDeleted,
  emitRoomMessagesUpdated,
});
engine.setWorkspaceHost(workspaceHost);

// ==================== Self-iteration safe core restart ====================
// An AI editing Tedcub's own backend must never kill/relaunch the app from inside its own turn.
// Instead it asks for a deferred restart: pre-build first (refuse on errors → never brick the app),
// then exit with code 75 once every room has been idle for 3s; the native shell respawns the core.
const CORE_RESTART_EXIT_CODE = 75;
const coreShellSupervised = process.env.TEDCUB_SHELL_SUPERVISED === "1";
let coreRestartTimer: NodeJS.Timeout | null = null;

function runServerPrebuild(): Promise<{ ok: boolean; output: string }> {
  const script = path.join(prototypeRoot, "scripts", "build-server.mjs");
  if (prototypeRoot.includes(".app/Contents/") || !fs.existsSync(script)) {
    return Promise.resolve({ ok: true, output: "embedded core: prebuild skipped" });
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script],
      { cwd: prototypeRoot, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({ ok: !err, output: `${stdout || ""}\n${stderr || ""}`.trim() });
      },
    );
  });
}

const runtimeHost = coreShellSupervised
  ? {
      async requestRestartWhenIdle(requestedByRoomId?: string) {
        if (coreRestartTimer) {
          return { ok: true, text: "核心重启已在排队：本轮结束、全部房间空闲后自动生效。请直接给出本轮总结并结束，不要等待或轮询。" };
        }
        const build = await runServerPrebuild();
        if (!build.ok) {
          return {
            ok: false,
            text: `预构建失败，已取消重启（当前核心照常运行，未受影响）。请先修复以下错误再调用：\n${build.output.slice(-1500)}`,
          };
        }
        let idleStreak = 0;
        coreRestartTimer = setInterval(() => {
          const busy = activeTurnHub.listRunningRoomIds().length + engine.getActiveTurnCount();
          idleStreak = busy === 0 ? idleStreak + 1 : 0;
          if (idleStreak >= 3) {
            if (coreRestartTimer) clearInterval(coreRestartTimer);
            console.log(`[SelfRestart] all rooms idle; restarting core (requested by ${requestedByRoomId || "unknown"})`);
            handleGracefulShutdown("self_restart", CORE_RESTART_EXIT_CODE);
          }
        }, 1_000);
        return {
          ok: true,
          text: "预构建通过，已排队重启：本轮结束且全部房间空闲 3 秒后，核心自动重启（约 5 秒，界面会自动刷新），新代码随即生效。请现在直接给出本轮总结并结束，不要等待、轮询或自行重启。",
        };
      },
    }
  : null;
engine.setRuntimeHost(runtimeHost);

// Dev-mode loopback endpoint: lets the web UI trigger a safe, prebuilt core hot-restart when idle.
app.post("/api/dev/reload-core", async (c) => {
  if (!isLocalDesktopRequest(c)) {
    return c.json({ ok: false, error: "Only desktop localhost can trigger dev core reload" }, 403);
  }
  if (!isDevPrototype) {
    return c.json({ ok: false, error: "Dev core reload is only available in local source mode" }, 403);
  }
  if (!coreShellSupervised) {
    return c.json(
      { ok: false, error: "当前核心未由桌面壳托管启动，无法自动热重启，请手动重启本地服务" },
      400,
    );
  }
  const activeCount = activeTurnHub.listRunningRoomIds().length + engine.getActiveTurnCount();
  if (activeCount > 0) {
    return c.json(
      {
        ok: false,
        busy: true,
        activeTurnCount: activeCount,
        error: "当前仍有对话正在执行，暂不中断核心；等待空闲后再试",
      },
      409,
    );
  }
  if (coreRestartTimer) {
    return c.json({ ok: true, restarting: true });
  }
  const build = await runServerPrebuild();
  if (!build.ok) {
    return c.json(
      {
        ok: false,
        error: `后端预构建失败，已保持旧核心运行：\n${build.output.slice(-1200)}`,
      },
      500,
    );
  }
  setTimeout(() => {
    handleGracefulShutdown("dev_reload", CORE_RESTART_EXIT_CODE);
  }, 120);
  return c.json({ ok: true, restarting: true });
});

// Streamable HTTP MCP endpoint for local `agy acp` / external agents (Bearer-token gated, localhost only)
app.post("/api/mcp", async (c) => {
  const authHeader = c.req.header("Authorization") || "";
  if (authHeader !== `Bearer ${mcpAuthToken}`) {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }, 401);
  }
  const defaultRoomId = c.req.header("X-Tedcub-Room-Id") || undefined;
  const defaultPersonaId = c.req.header("X-Tedcub-Persona-Id") || undefined;
  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const res = await handleTedcubMcpRequestAsync(kernel, payload, {
    defaultRoomId,
    defaultPersonaId,
    iosSimulatorPlugin,
    coreCapabilities,
    workspaceHost,
    runtimeHost,
    workflowHost,
  });
  if (res.status === 202 || !res.body) {
    return c.body(null, 202);
  }
  return c.json(res.body, res.status as 200);
});

// ==================== Built-in Core Capabilities (Desktop & Chrome Control) ====================

app.get("/api/capabilities/status", async (c) => {
  const probe = c.req.query("probe") === "1";
  const status = await coreCapabilities.getStatus(probe);
  return c.json({ ok: true, status });
});

app.post("/api/capabilities/toggle", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    id?: string;
    enabled?: boolean;
  };
  const id = body.id;
  if ((id !== "desktop-control" && id !== "browser-control") || typeof body.enabled !== "boolean") {
    return c.json({ ok: false, error: "Invalid capability id or enabled flag" }, 400);
  }
  coreCapabilities.setEnabled(id as CoreCapabilityId, body.enabled);
  const status = await coreCapabilities.getStatus(true);
  return c.json({ ok: true, status });
});

app.post("/api/capabilities/agentlimb/prepare-extension", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { reveal?: boolean };
  const result = coreCapabilities.prepareAgentLimbExtension();
  if (result.ok && body.reveal) {
    if (process.platform === "darwin") {
      execFile("open", ["-R", result.extensionDir], () => {});
    } else if (process.platform === "win32") {
      execFile("explorer.exe", [result.extensionDir], () => {});
    }
  }
  const status = await coreCapabilities.getStatus(true);
  return c.json({ ...result, status });
});

// ==================== External On-Demand Plugin: iOS Simulator ====================

app.get("/api/plugins/ios-simulator/status", async (c) => {
  const probeEnv = c.req.query("probe") === "1";
  const status = await iosSimulatorPlugin.getStatus({ probeEnv });
  return c.json({ ok: true, status });
});

app.post("/api/plugins/ios-simulator/install", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    repoUrl?: string;
    enableAfter?: boolean;
    updateIfExists?: boolean;
  };
  try {
    const status = await iosSimulatorPlugin.install({
      repoUrl: typeof body.repoUrl === "string" ? body.repoUrl : undefined,
      enableAfter: typeof body.enableAfter === "boolean" ? body.enableAfter : true,
      updateIfExists: typeof body.updateIfExists === "boolean" ? body.updateIfExists : true,
    });
    return c.json({ ok: true, status });
  } catch (err) {
    const status = await iosSimulatorPlugin.getStatus();
    return c.json({ ok: false, error: (err as Error).message, status }, 400);
  }
});

app.post("/api/plugins/ios-simulator/toggle", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    enabled?: boolean;
    autoShutdownOnTabClose?: boolean;
  };
  try {
    if (typeof body.autoShutdownOnTabClose === "boolean") {
      await iosSimulatorPlugin.setAutoShutdownOnTabClose(body.autoShutdownOnTabClose);
    }
    if (typeof body.enabled === "boolean") {
      await iosSimulatorPlugin.setEnabled(body.enabled);
    }
    const status = await iosSimulatorPlugin.getStatus();
    return c.json({ ok: true, status });
  } catch (err) {
    const status = await iosSimulatorPlugin.getStatus();
    return c.json({ ok: false, error: (err as Error).message, status }, 400);
  }
});

app.post("/api/plugins/ios-simulator/uninstall", async (c) => {
  const status = await iosSimulatorPlugin.uninstall();
  return c.json({ ok: true, status });
});

app.post("/api/plugins/ios-simulator/start", async (c) => {
  try {
    const info = await iosSimulatorPlugin.ensureRunning();
    iosSimulatorPlugin.markViewerVisible(true);
    const status = await iosSimulatorPlugin.getStatus();
    return c.json({ ok: true, ...info, status });
  } catch (err) {
    const status = await iosSimulatorPlugin.getStatus();
    return c.json({ ok: false, error: (err as Error).message, status }, 400);
  }
});

app.post("/api/plugins/ios-simulator/sleep", async (c) => {
  const res = await iosSimulatorPlugin.sleepViewer();
  return c.json(res);
});

app.post("/api/plugins/ios-simulator/tab-closed", async (c) => {
  const res = await iosSimulatorPlugin.handleTabClosed();
  const status = await iosSimulatorPlugin.getStatus();
  return c.json({ ...res, status });
});

app.get("/api/plugins/ios-simulator/proxy", (c) => {
  return c.redirect("/api/plugins/ios-simulator/proxy/", 302);
});

app.all("/api/plugins/ios-simulator/proxy/*", async (c) => {
  try {
    const prefix = "/api/plugins/ios-simulator/proxy";
    const reqUrl = new URL(c.req.url);
    const subPath = reqUrl.pathname.slice(prefix.length) || "/";
    // Guard: while viewer is hidden, never serve frames or resurrect a reaped sidecar from stray polls.
    if (!iosSimulatorPlugin.isViewerVisible()) {
      if (subPath === "/api/frame" || subPath === "/api/stream") {
        return c.body(null, 204);
      }
      if (!iosSimulatorPlugin.isRunning()) {
        if (subPath === "/api/status" || subPath === "/api/health") {
          return c.json({ ok: true, sleeping: true, booted: false, devices: [] });
        }
        if (subPath !== "/" && !subPath.startsWith("/assets/")) {
          return c.json({ ok: false, sleeping: true, error: "Simulator viewer is hidden" }, 503);
        }
      }
      if (subPath === "/api/status" && !reqUrl.searchParams.has("passive")) {
        reqUrl.searchParams.set("passive", "1");
      }
    }
    const { port: simPort } = await iosSimulatorPlugin.ensureRunning();
    const upstreamUrl = `http://127.0.0.1:${simPort}${subPath}${reqUrl.search}`;
    const method = c.req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const bodyBuf = hasBody ? await c.req.arrayBuffer() : undefined;
    const isStreamPath = subPath === "/api/stream";

    const upstreamRes = await fetch(upstreamUrl, {
      method,
      headers: hasBody
        ? { "Content-Type": c.req.header("Content-Type") || "application/json" }
        : undefined,
      body: hasBody && bodyBuf ? bodyBuf : undefined,
      signal: isStreamPath ? c.req.raw.signal : AbortSignal.timeout(45_000),
    });

    const headers = new Headers();
    const ct = upstreamRes.headers.get("content-type");
    if (ct) headers.set("Content-Type", ct);
    const frameSeq = upstreamRes.headers.get("x-frame-seq");
    if (frameSeq) headers.set("X-Frame-Seq", frameSeq);
    headers.set("Cache-Control", "no-store");

    if (upstreamRes.status === 204) {
      return new Response(null, { status: 204, headers });
    }
    if (isStreamPath || (ct && ct.includes("multipart/x-mixed-replace"))) {
      headers.set("X-Accel-Buffering", "no");
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers,
      });
    }
    const payloadBuf = await upstreamRes.arrayBuffer();
    return new Response(payloadBuf, {
      status: upstreamRes.status,
      headers,
    });
  } catch (err) {
    iosSimulatorPlugin.invalidateHealthCache();
    return c.json({ ok: false, error: (err as Error).message }, 502);
  }
});

app.post("/api/trails", async (c) => {
  const body = await c.req.json();
  const sign = String(body.sign || "+") as TrailSign;
  if (!["+", "-", "x", "~", "!"].includes(sign)) {
    return c.json({ error: "Invalid trail sign" }, 400);
  }
  const target = String(body.target || "").trim();
  const note = String(body.note || "").trim();
  if (!target || !note) {
    return c.json({ error: "target and note are required" }, 400);
  }
  const entry = kernel.appendTrail(sign, target, note, {
    until: typeof body.until === "string" && body.until.trim() ? body.until.trim() : undefined,
    req: Array.isArray(body.req) ? body.req.map(String).filter(Boolean) : undefined,
    targetHub: Boolean(body.targetHub),
  });
  return c.json({ entry, trails: kernel.smellTrails() }, 201);
});

app.get("/api/llm/catalog", async (c) => {
  const config = engine.getPersistedModulesSnapshot();
  const enabled = engine.getModulesPublicState().filter((module) => module.enabled);
  const modules = await Promise.all(enabled.map(async (module) => ({
    mode: module.id,
    defaultModel: module.id === "gemini-cli" ? splitAgyModel(module.defaultModel).model : module.defaultModel,
    ...await llmCatalog.get(module, config[module.id], c.req.query("refresh") === "1"),
  })));
  c.header("Cache-Control", "no-store");
  return c.json({ modules });
});

app.get("/api/quotas", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json(quotaMonitor.snapshot());
});

app.post("/api/quotas/refresh", async (c) => {
  const raw = await c.req.text();
  let body: unknown;
  try { body = raw ? JSON.parse(raw) : {}; } catch { return c.json({ error: "Invalid JSON object" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "source")) {
    return c.json({ error: "Invalid refresh payload" }, 400);
  }
  const source = (body as { source?: unknown }).source;
  if (source !== undefined && source !== "agy" && source !== "magpie") {
    return c.json({ error: "Invalid source" }, 400);
  }
  c.header("Cache-Control", "no-store");
  return c.json(await quotaMonitor.refresh(source));
});

app.post("/api/quotas/reset", async (c) => {
  const raw = await c.req.text();
  let body: unknown;
  try { body = raw ? JSON.parse(raw) : {}; } catch { return c.json({ error: "Invalid JSON object" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "targetKey" && key !== "cardIndex")) {
    return c.json({ error: "Invalid reset payload" }, 400);
  }
  const { targetKey, cardIndex } = body as { targetKey?: unknown; cardIndex?: unknown };
  if (typeof targetKey !== "string" || !targetKey.trim()) {
    return c.json({ error: "Missing targetKey" }, 400);
  }
  if (cardIndex !== undefined && (typeof cardIndex !== "number" || !Number.isInteger(cardIndex) || cardIndex < 1 || cardIndex > 99)) {
    return c.json({ error: "Invalid cardIndex" }, 400);
  }
  c.header("Cache-Control", "no-store");
  try {
    return c.json(await quotaMonitor.useResetCard({ targetKey: targetKey.trim(), cardIndex }));
  } catch (error) {
    if (error instanceof QuotaResetError) {
      return c.json({ error: error.message, code: error.code }, error.status as 400 | 404 | 409 | 502 | 503 | 504);
    }
    return c.json({ error: "Failed to redeem reset card" }, 500);
  }
});

app.get("/api/config/llm", async (c) => {
  await engine.refreshOllamaStateIfStale(5_000);
  return c.json({
    llm: publicLlmSelection(engine.getLlmPublicConfig()),
    modules: engine.getModulesPublicState(),
    providers: engine.listProviderPlugins(),
  });
});

app.get("/api/providers", (c) => {
  return c.json({
    providers: engine.listProviderPlugins(),
    modules: engine.getModulesPublicState(),
    activeMode: engine.getLlmPublicConfig().mode,
  });
});

app.patch("/api/config/llm/modules/:id", async (c) => {
  const id = normalizeEngineMode(c.req.param("id"));
  const body = (await c.req.json().catch(() => ({}))) as {
    enabled?: boolean;
    defaultModel?: string;
    baseUrl?: string;
    apiKey?: string;
    models?: string[];
  };
  const result = await engine.updateProviderModule(id, {
    enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
    defaultModel: typeof body.defaultModel === "string" ? body.defaultModel : undefined,
    baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
    apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
    models: Array.isArray(body.models) ? body.models.map(String) : undefined,
  });
  const effective = engine.getLlmPublicConfig();
  const fbCfg = engine.getPersistedFallbackConfig();
  savePersistedLlmConfig({
    mode: effective.mode,
    baseUrl: effective.baseUrl || undefined,
    model: effective.model,
    effort: effective.effort,
    modules: engine.getPersistedModulesSnapshot(),
    fallbackModule: fbCfg.fallbackModule,
  });
  return c.json({
    ok: result.applied,
    applied: result.applied,
    warning: result.warning || null,
    notice: result.notice || null,
    serviceAction: result.serviceAction || null,
    autoActivatedFallback: result.autoActivatedFallback || null,
    module: result.module || null,
    llm: effective,
    modules: engine.getModulesPublicState(),
    providers: engine.listProviderPlugins(),
    detectedClis: detectInstalledExternalClis(),
  });
});

app.put("/api/config/llm/fallback", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { moduleId?: string | null };
  const rawId = body.moduleId;
  const targetId = rawId === null || rawId === "" || rawId === undefined ? null : normalizeEngineMode(rawId);
  const result = await engine.setFallbackModule(targetId);
  const effective = engine.getLlmPublicConfig();
  const fbCfg = engine.getPersistedFallbackConfig();
  if (result.applied) {
    savePersistedLlmConfig({
      mode: effective.mode,
      baseUrl: effective.baseUrl || undefined,
      model: effective.model,
      effort: effective.effort,
      modules: engine.getPersistedModulesSnapshot(),
      fallbackModule: fbCfg.fallbackModule,
    });
  }
  return c.json({
    ok: result.applied,
    applied: result.applied,
    warning: result.warning || null,
    fallback: result.fallback,
    llm: effective,
    modules: engine.getModulesPublicState(),
    providers: engine.listProviderPlugins(),
    detectedClis: detectInstalledExternalClis(),
  });
});

app.post("/api/config/llm/evaluate", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { timeoutMs?: number };
  const timeoutMs =
    typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
      ? body.timeoutMs
      : undefined;
  const result = await engine.evaluateAllChannels({ timeoutMs });
  return c.json({
    ok: true,
    channels: result.channels,
    evaluatedAt: result.evaluatedAt,
    llm: engine.getLlmPublicConfig(),
    modules: engine.getModulesPublicState(),
    providers: engine.listProviderPlugins(),
    detectedClis: detectInstalledExternalClis(),
  });
});

app.get("/api/setup/diagnostics", (c) => {
  return c.json({
    ok: true,
    apiEndpoint: `http://127.0.0.1:${port}/api/config/llm`,
    healthEndpoint: `http://127.0.0.1:${port}/api/health`,
    configFilePath: llmConfigFilePath,
    llm: engine.getLlmPublicConfig(),
    detectedClis: detectInstalledExternalClis(),
    recommendedMcps: [
      {
        id: "browser-automation",
        name: "Browser Automation MCP (Playwright / AgentLimb)",
        purpose: "Web inspection, live verification, and interactive form workflows",
        purposeZh: "网页巡检、实盘取证与表单交互",
        installHint: "npx -y @playwright/mcp@latest",
      },
      {
        id: "desktop-cua",
        name: "Desktop GUI Automation MCP (CUA Driver)",
        purpose: "Background control of native desktop apps and windows",
        purposeZh: "原生桌面应用后台操控与窗口调度",
        installHint: "Install native desktop CUA MCP server",
      },
      {
        id: "sop-md",
        name: "SOP.md Procedural Memory MCP",
        purpose: "Cross-session workflow activation, pitfall trails, and resumable runs",
        purposeZh: "跨会话工作流节点激活、痕量避坑与断点续跑",
        installHint: "pip install sop-md && sop-md mcp",
      },
    ],
  });
});

app.post("/api/ollama/pull", async (c) => {
  let body: {
    model?: string;
    autoSelect?: boolean;
    activateAsDefault?: boolean;
  } = {};
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    body = {};
  }
  const modelName = String(body.model || "").trim();
  if (!modelName) {
    return c.json({ ok: false, error: "缺少模型名称（model）" }, 400);
  }

  return streamSSE(c, async (stream) => {
    const abortController = new AbortController();
    stream.onAbort(() => abortController.abort());

    const writeQueue: Array<Promise<void>> = [];
    let lastEmitTs = 0;
    let lastEmitPct = -1;
    let lastEmitStatus = "";
    const enqueueEvent = (eventName: string, data: unknown) => {
      const p = stream
        .writeSSE({
          event: eventName,
          data: JSON.stringify(data),
        })
        .catch(() => {
          // client disconnected
        });
      writeQueue.push(p);
    };

    try {
      const result = await engine.pullOllamaModel(
        modelName,
        {
          autoSelect: body.autoSelect !== false,
          activateAsDefault: Boolean(body.activateAsDefault),
        },
        (ev) => {
          const now = Date.now();
          // Throttle noisy byte ticks slightly while always flushing status changes & 100%
          if (
            ev.percent < 100 &&
            ev.percent === lastEmitPct &&
            ev.status === lastEmitStatus &&
            now - lastEmitTs < 120
          ) {
            return;
          }
          lastEmitTs = now;
          lastEmitPct = ev.percent;
          lastEmitStatus = ev.status;
          enqueueEvent("progress", { type: "progress", ...ev });
        },
        abortController.signal,
      );

      const fbCfg = engine.getPersistedFallbackConfig();
      savePersistedLlmConfig({
        mode: result.llm.mode,
        baseUrl: result.llm.baseUrl || undefined,
        model: result.llm.model,
        effort: result.llm.effort,
        modules: engine.getPersistedModulesSnapshot(),
        fallbackModule: fbCfg.fallbackModule,
      });

      enqueueEvent("done", {
        type: "done",
        model: result.model,
        llm: result.llm,
        modules: result.modules,
        providers: engine.listProviderPlugins(),
      });
    } catch (err) {
      if (!abortController.signal.aborted) {
        enqueueEvent("error", {
          type: "error",
          message: (err as Error)?.message || "Ollama 模型下载失败",
        });
      }
    } finally {
      await Promise.allSettled(writeQueue);
    }
  });
});

app.post("/api/setup/auto-bootstrap", async (c) => {
  let body: {
    allowAutoInstall?: boolean;
    preserveActiveMode?: boolean;
    lang?: "zh" | "en";
  } = {};
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    body = {};
  }

  return streamSSE(c, async (stream) => {
    const abortController = new AbortController();
    stream.onAbort(() => abortController.abort());

    const writeQueue: Array<Promise<void>> = [];
    const enqueueEvent = (eventName: string, data: unknown) => {
      const p = stream
        .writeSSE({
          event: eventName,
          data: JSON.stringify(data),
        })
        .catch(() => {
          // client disconnected
        });
      writeQueue.push(p);
    };

    try {
      const summary = await engine.runAutoBootstrap(
        {
          allowAutoInstall: body.allowAutoInstall !== false,
          preserveActiveMode: Boolean(body.preserveActiveMode),
          lang: body.lang === "en" ? "en" : "zh",
          signal: abortController.signal,
        },
        (evt) => {
          enqueueEvent(evt.type, evt);
        },
      );

      if (summary.ready) {
        const effective = engine.getLlmPublicConfig();
        const fbCfg = engine.getPersistedFallbackConfig();
        savePersistedLlmConfig({
          mode: effective.mode,
          baseUrl: effective.baseUrl || undefined,
          model: effective.model,
          effort: effective.effort,
          modules: engine.getPersistedModulesSnapshot(),
          fallbackModule: fbCfg.fallbackModule,
          lastWorking: fbCfg.lastWorking,
        });
      }

      enqueueEvent("snapshot", {
        type: "snapshot",
        summary,
        llm: engine.getLlmPublicConfig(),
        modules: engine.getModulesPublicState(),
        fallback: engine.getFallbackStatus(),
        detectedClis: detectInstalledExternalClis(),
      });
    } catch (err) {
      enqueueEvent("error", {
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      await Promise.allSettled(writeQueue);
    }
  });
});

app.post("/api/config/llm", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Invalid JSON object" }, 400);
  const mode = normalizeEngineMode(body.mode);
  const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : undefined;
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : undefined;
  const rawModel = typeof body.model === "string" ? body.model.trim() : undefined;
  const legacy = mode === "gemini-cli" && rawModel ? splitAgyModel(rawModel) : undefined;
  const model = legacy?.model ?? rawModel;
  const effort = body.effort === null ? undefined : body.effort ?? legacy?.effort;
  const current = engine.getLlmPublicConfig();
  const modelForValidation = model ?? current.model;
  if (body.effort != null && (!isThinkingEffort(effort)
    || !effortSupported(mode, modelForValidation, effort, mode === "openai-compatible" ? baseUrl : undefined))) {
    return c.json({ error: "Invalid effort" }, 400);
  }
  const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
  const result = await engine.updateLlmConfig({
    mode,
    baseUrl,
    apiKey,
    model,
    ...(body.effort !== undefined || legacy?.effort ? { effort } : {}),
  });
  const effective = publicLlmSelection(engine.getLlmPublicConfig());
  let updatedRoom = null;
  if (result.applied) {
    savePersistedLlmConfig({
      mode: effective.mode,
      baseUrl: effective.baseUrl || baseUrl,
      ...(apiKey ? { apiKey } : {}),
      model: effective.model,
      effort: effective.effort,
      modules: engine.getPersistedModulesSnapshot(),
    });
    if (roomId && kernel.getRoom(roomId)) {
      updatedRoom = kernel.updateRoom(roomId, {
        preferredLlm: { mode: effective.mode, model: effective.model, effort: effective.effort },
      });
    }
  }
  const tokenOptimization = getActiveTokenOptimizationState({ syncIfAuto: result.applied });
  return c.json({
    ok: result.applied,
    applied: result.applied,
    warning: result.warning || null,
    llm: effective,
    kernelConfig: kernel.getContextConfig(),
    tokenOptimization,
    modules: engine.getModulesPublicState(),
    providers: engine.listProviderPlugins(),
    detectedClis: detectInstalledExternalClis(),
    ...(updatedRoom ? { room: publicRoom(updatedRoom) } : {}),
  });
});

app.get("/api/token-optimization/summary", (c) => {
  const daysRaw = c.req.query("days");
  const parsedDays = daysRaw !== undefined ? Number(daysRaw) : 14;
  const days = Number.isFinite(parsedDays) && parsedDays >= 0 ? Math.floor(parsedDays) : 14;
  const baseline = c.req.query("baseline") || "standard";
  const tokenOptimization = getActiveTokenOptimizationState({ syncIfAuto: true });
  const traces = kernel.listAllTraces();
  const summary = aggregateTokenOptimizationSummary(traces, { days, baseline });
  return c.json({
    summary,
    context: kernel.getContextConfig(),
    tokenOptimization,
  });
});

const TOKEN_CALIBRATOR_MARKER = "<!-- tedcub:token-calibrator -->";

app.post("/api/token-optimization/open-calibrator", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { locale?: string };
  const locale = normalizeAppLocale(body?.locale ?? "zh-CN");
  const isZh = locale === "zh-CN";

  const tokenOptimization = getActiveTokenOptimizationState({ syncIfAuto: true });
  const llm = engine.getLlmPublicConfig();
  const traces = kernel.listAllTraces();
  const telemetry = summarizeModelTraceTelemetry(traces, llm.mode, llm.model);
  const profile = tokenOptimization.profile;
  const isClaude = /\bclaude\b/i.test(llm.model || "") || llm.mode === "claude-cli";
  const isCodex = /\b(?:gpt-5|codex)\b/i.test(llm.model || "") || llm.mode === "codex-cli";

  const observedPRewrite = telemetry.avgFirstStepTokens > 0 ? telemetry.avgFirstStepTokens : 22_000;
  const observedGrowth = telemetry.avgStepGrowthTokens > 0 ? telemetry.avgStepGrowthTokens : 2_139;
  const stdWriteMult = isClaude || isCodex ? 1.25 : 1.0;
  const stdPrediction = computeGeneralizedEoqPrediction({
    pShared: 0,
    pRewrite: observedPRewrite,
    avgStepGrowth: observedGrowth,
    cacheReadMult: profile.referenceCacheReadMultiplier || 0.1,
    cacheWriteMult: stdWriteMult,
    cliffLimit: profile.contextTier === "large-200k+" ? 200_000 : null,
    contextTier: profile.contextTier,
  });
  const longTtlPrediction = isClaude
    ? computeGeneralizedEoqPrediction({
        pShared: 0,
        pRewrite: observedPRewrite,
        avgStepGrowth: observedGrowth,
        cacheReadMult: 0.05,
        cacheWriteMult: 2.0,
        cliffLimit: 200_000,
        contextTier: profile.contextTier,
      })
    : null;

  const systemPrompt = isZh
    ? [
        TOKEN_CALIBRATOR_MARKER,
        "你是 Tedcub 内置的「Token 省流校准师」，专职帮用户校准当前模型的自动切段档位并绑定到 modelTokenOverrides。",
        "严格遵守 3 条纪律：",
        "1. 零额外烧 Token：直接基于首条消息中已提取的本机实盘遥测与广义 EOQ 预测作分析，禁止发起无意义的压测调用；如果样本数 < 6 轮，诚实提示先正常使用几轮再来复测，或询问套餐缓存 TTL（5m vs 1h）给出保守建议。",
        "2. 严格遵守安全护栏：存在 200K 长上下文 2× 悬崖的模型软切封顶 120K（硬切 180K < 200K）；64K-128K 窗口模型封顶 32K；Ollama 本地模型封顶 16K；60K 与相邻档成本差 < 5% 时优先稳健的 60K。",
        `3. 结论落地：用原生 ask_question 请用户一键确认是否将推荐档位绑定到当前模型（key: "${tokenOptimization.modelKey}"）。用户确认后，调用 curl 向 http://127.0.0.1:${port}/api/config/context 提交 modelTokenOverride（source: "calibrated"）立即生效；若当前为只读权限无法执行命令，直接提示用户在「省流与账单」页面底部点击对应档位即可完成绑定。`,
      ].join("\n")
    : [
        TOKEN_CALIBRATOR_MARKER,
        "You are Tedcub's built-in Token Calibration Assistant, dedicated to calibrating the active model's rollover soft limit and binding it to modelTokenOverrides.",
        "Strictly follow 3 rules:",
        "1. Zero wasted tokens: Base your analysis directly on the local telemetry and generalized EOQ prediction provided in the prompt—never run synthetic stress tests. If sampleTurns < 6, tell the user honestly to use the model for a few normal turns first (or ask their cache TTL tier 5m vs 1h for a conservative estimate).",
        "2. Safety guardrails: Models with a >200K 2x cliff cap soft limit at 120K (hard 180K < 200K); 64K-128K models cap at 32K; local Ollama models cap at 16K; prefer 60K when within 5% of adjacent presets.",
        `3. Confirm & persist: Use ask_question to let the user confirm binding the recommended preset to key "${tokenOptimization.modelKey}". Once confirmed, POST modelTokenOverride (source: "calibrated") to http://127.0.0.1:${port}/api/config/context via curl; if shell execution is unavailable in read-only mode, instruct the user to click that preset in the Token Optimization panel to bind it.`,
      ].join("\n");

  let persona = kernel
    .listPersonas()
    .find((p) => (p.systemPrompt || "").includes(TOKEN_CALIBRATOR_MARKER));
  if (!persona) {
    persona = kernel.createPersona({
      name: isZh ? "Token 省流校准师" : "Token Calibrator",
      role: isZh ? "模型切段复测与校准助手" : "Rollover Calibration Assistant",
      bio: isZh
        ? "基于本机实盘日志与广义 EOQ 算法，为当前模型校准最优切段档位"
        : "Calibrates the optimal segment rollover limit for your active model from real local traces",
      systemPrompt,
      inContacts: false,
      profileInitialized: true,
    });
  } else {
    persona = kernel.updatePersona(persona.id, { systemPrompt }).persona;
  }

  const opened = kernel.openDirectChatForPersona(persona.id);
  const sourceLabelZh: Record<string, string> = {
    calibrated: "本机已复测绑定",
    manual: "手动绑定",
    builtin: "内置最优基线",
    fallback: "全局默认兜底",
  };
  const sourceLabelEn: Record<string, string> = {
    calibrated: "Calibrated override",
    manual: "Manual override",
    builtin: "Built-in optimal",
    fallback: "Global fallback",
  };

  const presetTable = stdPrediction.presetCosts
    .map(
      (c) =>
        `${Math.round(c.preset / 1000)}K(硬${Math.round(c.hardLimit / 1000)}K): ~${c.equivTokensPerStep} tok/步 (${c.deltaVsBestPct === 0 ? "最低" : `+${c.deltaVsBestPct}%`})`,
    )
    .join(" | ");
  const presetTableEn = stdPrediction.presetCosts
    .map(
      (c) =>
        `${Math.round(c.preset / 1000)}K(hard ${Math.round(c.hardLimit / 1000)}K): ~${c.equivTokensPerStep} tok/step (${c.deltaVsBestPct === 0 ? "best" : `+${c.deltaVsBestPct}%`})`,
    )
    .join(" | ");

  const prompt = isZh
    ? [
        `请帮我复测并校准当前活跃模型的最优自动切段档位：`,
        `- 模型组合：\`${tokenOptimization.modelKey}\`（通道 \`${llm.mode}\`，模型 \`${llm.model || "默认"}\`，家族：${profile.familyLabel}）`,
        `- 当前生效：${Math.round(tokenOptimization.effectiveLimit / 1000)}K 软切 / ${Math.round((tokenOptimization.effectiveLimit * 1.5) / 1000)}K 硬切（来源：${sourceLabelZh[tokenOptimization.effectiveSource] || tokenOptimization.effectiveSource}${tokenOptimization.activeOverride?.updatedAt ? ` · ${tokenOptimization.activeOverride.updatedAt.slice(0, 10)}` : ""}）`,
        `- 本机真实遥测（零额外消耗）：共 ${telemetry.sampleTurns} 轮样本（${telemetry.enoughSamples ? "样本充足" : "样本偏少，建议 ≥6 轮"}），平均段首输入 ~${telemetry.avgFirstStepTokens || 0} tok，平均每步增长 g ≈ ${telemetry.avgStepGrowthTokens || 0} tok，中位深度 ~${telemetry.medianDepthTokens || 0} tok，缓存命中率 ${(telemetry.cacheHitRate * 100).toFixed(1)}%，200K 悬崖触发 ${telemetry.cliffHits} 次`,
        `- 广义 EOQ 预演（标准口径）：理论最优 L* ≈ ${Math.round(stdPrediction.continuousOptimalTokens / 1000)}K → 推荐 ${Math.round(stdPrediction.recommendedPreset / 1000)}K；五档对比：${presetTable}`,
        ...(longTtlPrediction
          ? [
              `- 若你的 Claude 套餐开启 1h TTL（写 2.0× / 读 0.05×）：理论最优 L* ≈ ${Math.round(longTtlPrediction.continuousOptimalTokens / 1000)}K → 推荐 ${Math.round(longTtlPrediction.recommendedPreset / 1000)}K`,
            ]
          : []),
        `请给出简明诊断结论，并用交互确认卡问我是否直接保存为 \`${tokenOptimization.modelKey}\` 的专属配置（落盘接口：\`POST http://127.0.0.1:${port}/api/config/context\`，body: \`{"modelTokenOverride":{"key":"${tokenOptimization.modelKey}","softTokenLimit":<值>,"source":"calibrated","note":"<原因>"}}\`）。`,
      ].join("\n")
    : [
        `Please calibrate the optimal auto-rollover soft limit for my currently active model:`,
        `- Model key: \`${tokenOptimization.modelKey}\` (provider \`${llm.mode}\`, model \`${llm.model || "default"}\`, family: ${profile.familyLabel})`,
        `- Active limit: ${Math.round(tokenOptimization.effectiveLimit / 1000)}K soft / ${Math.round((tokenOptimization.effectiveLimit * 1.5) / 1000)}K hard (source: ${sourceLabelEn[tokenOptimization.effectiveSource] || tokenOptimization.effectiveSource})`,
        `- Local telemetry (read-only): ${telemetry.sampleTurns} sample turns (${telemetry.enoughSamples ? "sufficient" : "low sample count, >=6 recommended"}), avg first-step ~${telemetry.avgFirstStepTokens || 0} tok, avg step growth g ≈ ${telemetry.avgStepGrowthTokens || 0} tok, median depth ~${telemetry.medianDepthTokens || 0} tok, cache hit ${(telemetry.cacheHitRate * 100).toFixed(1)}%, >200K cliff hits: ${telemetry.cliffHits}`,
        `- Generalized EOQ (standard): L* ≈ ${Math.round(stdPrediction.continuousOptimalTokens / 1000)}K -> recommended ${Math.round(stdPrediction.recommendedPreset / 1000)}K; presets: ${presetTableEn}`,
        ...(longTtlPrediction
          ? [
              `- If on Claude 1h TTL (2.0x write / 0.05x read): L* ≈ ${Math.round(longTtlPrediction.continuousOptimalTokens / 1000)}K -> recommended ${Math.round(longTtlPrediction.recommendedPreset / 1000)}K`,
            ]
          : []),
        `Give me a concise recommendation and use ask_question to confirm saving it for \`${tokenOptimization.modelKey}\` (persist via \`POST http://127.0.0.1:${port}/api/config/context\` with \`{"modelTokenOverride":{"key":"${tokenOptimization.modelKey}","softTokenLimit":<value>,"source":"calibrated","note":"<reason>"}}\`).`,
      ].join("\n");

  return c.json({
    ok: true,
    room: opened.room,
    rooms: opened.rooms,
    personas: kernel.listPersonas(),
    prompt,
    tokenOptimization,
    telemetry,
    prediction: stdPrediction,
  });
});

app.get("/api/config/context", (c) => {
  const tokenOptimization = getActiveTokenOptimizationState({ syncIfAuto: true });
  return c.json({ context: kernel.getContextConfig(), tokenOptimization });
});

app.post("/api/config/context", async (c) => {
  const body = await c.req.json();
  const llm = engine.getLlmPublicConfig();
  const nextMode =
    body.rolloverSoftTokenMode === "auto" || body.rolloverSoftTokenMode === "manual"
      ? body.rolloverSoftTokenMode
      : undefined;

  if (body.modelTokenOverride && typeof body.modelTokenOverride === "object") {
    const ov = body.modelTokenOverride as {
      key?: string;
      provider?: string;
      model?: string;
      softTokenLimit?: number | null;
      source?: "calibrated" | "manual";
      note?: string;
    };
    const targetKey =
      typeof ov.key === "string" && ov.key.trim()
        ? ov.key.trim().toLowerCase()
        : buildModelTokenKey(ov.provider ?? llm.mode, ov.model ?? llm.model);
    const activeKey = buildModelTokenKey(llm.mode, llm.model);
    kernel.setModelTokenOverride({
      key: targetKey,
      softTokenLimit:
        ov.softTokenLimit === null
          ? null
          : typeof ov.softTokenLimit === "number"
            ? ov.softTokenLimit
            : null,
      source: ov.source === "calibrated" ? "calibrated" : "manual",
      note: typeof ov.note === "string" ? ov.note : undefined,
    });
    if (
      targetKey === activeKey &&
      typeof ov.softTokenLimit === "number" &&
      Number.isFinite(ov.softTokenLimit) &&
      ov.softTokenLimit >= 4000
    ) {
      kernel.updateContextConfig({ rolloverSoftTokenLimit: ov.softTokenLimit });
    }
  }

  const next = kernel.updateContextConfig({
    rolloverSoftTokenLimit:
      typeof body.rolloverSoftTokenLimit === "number" ? body.rolloverSoftTokenLimit : undefined,
    rolloverSoftTokenMode: nextMode,
    modelTokenOverrides:
      body.modelTokenOverrides && typeof body.modelTokenOverrides === "object"
        ? body.modelTokenOverrides
        : undefined,
    rolloverWindowTurns:
      typeof body.rolloverWindowTurns === "number" ? body.rolloverWindowTurns : undefined,
    autoRolloverBaton:
      typeof body.autoRolloverBaton === "boolean" ? body.autoRolloverBaton : undefined,
    rolloverCarryoverTurns:
      typeof body.rolloverCarryoverTurns === "number" ? body.rolloverCarryoverTurns : undefined,
    sopHubDir:
      body.sopHubDir === null || typeof body.sopHubDir === "string" ? body.sopHubDir : undefined,
    workspaceRootDir:
      body.workspaceRootDir === null || typeof body.workspaceRootDir === "string"
        ? body.workspaceRootDir
        : undefined,
  });
  const tokenOptimization = getActiveTokenOptimizationState({
    syncIfAuto: next.rolloverSoftTokenMode === "auto" || Boolean(body.modelTokenOverride),
  });
  return c.json({
    context: kernel.getContextConfig(),
    tokenOptimization,
    hub: kernel.getHubSnapshot(),
    defaultWorkDir: kernel.resolveDefaultWorkDir(),
  });
});

// ==================== Standardized Harness Authorization (Layer 2B) ====================

function buildManagersGovernanceSnapshot() {
  return kernel
    .listRooms()
    .filter((r) => isManagerRoom(r))
    .map((r) => {
      const p = r.personas.find((x) => x.id === r.primaryPersonaId) || r.personas[0];
      const orchestrate = r.authState?.capabilities?.orchestrate === "ask" ? "ask" : "allow";
      return {
        roomId: r.id,
        name: p?.name || r.name,
        role: p?.role || "",
        avatar: p?.avatar,
        orchestrate: orchestrate as "allow" | "ask",
        dispatchesToday: countDispatchesToday(kernel, r.id),
        dailyOverrideActive: hasDispatchDailyOverrideToday(kernel, r.id),
      };
    });
}

app.get("/api/auth/policy", (c) => {
  return c.json({
    policy: engine.authManager.getPolicy(),
    managers: buildManagersGovernanceSnapshot(),
    pending: engine.authManager.listPending(),
    audit: engine.authManager.getAuditLog(30),
    platform: process.platform,
  });
});

app.put("/api/auth/policy", async (c) => {
  const body = (await c.req.json()) as Partial<HarnessAuthPolicy> & {
    applyPresetOnly?: PermissionProfilePreset;
  };
  try {
    const policy = body.applyPresetOnly
      ? engine.authManager.applyPreset(body.applyPresetOnly)
      : engine.authManager.updatePolicy(body);
    return c.json({
      policy,
      managers: buildManagersGovernanceSnapshot(),
      pending: engine.authManager.listPending(),
      audit: engine.authManager.getAuditLog(30),
    });
  } catch (err) {
    return c.json({ error: (err as Error).message || "Invalid policy update" }, 400);
  }
});

app.post("/api/auth/directories", async (c) => {
  const body = await c.req.json();
  const dirPath = typeof body?.path === "string" ? body.path.trim() : "";
  if (!dirPath) return c.json({ error: "path is required" }, 400);
  const policy = engine.authManager.addAllowedDirectory(dirPath);
  return c.json({ policy }, 201);
});

app.delete("/api/auth/directories", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const dirPath =
    typeof body?.path === "string"
      ? body.path.trim()
      : (c.req.query("path") || "").trim();
  if (!dirPath) return c.json({ error: "path is required" }, 400);
  const policy = engine.authManager.removeAllowedDirectory(dirPath);
  return c.json({ policy });
});

app.get("/api/rooms/:id/auth", (c) => {
  const roomId = c.req.param("id");
  const snapshot = engine.getRoomAuthSnapshot(roomId);
  if (!snapshot) return c.json({ error: "Room not found" }, 404);
  return c.json({
    snapshot,
    pending: engine.authManager.listPending(roomId),
    audit: engine.authManager.getAuditLog(30, roomId),
    platform: process.platform,
  });
});

app.put("/api/rooms/:id/auth", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  try {
    const { room, snapshot } = engine.updateRoomAuth(roomId, body);
    emitRoomUpdated(room);
    return c.json({
      room,
      snapshot,
      pending: engine.authManager.listPending(roomId),
      audit: engine.authManager.getAuditLog(30, roomId),
    });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/rooms/:id/auth/directories", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const dirPath = typeof body?.path === "string" ? body.path.trim() : "";
  if (!dirPath) return c.json({ error: "path is required" }, 400);
  try {
    const { room, snapshot } = engine.updateRoomAuth(roomId, { addDirectory: dirPath });
    emitRoomUpdated(room);
    return c.json({ room, snapshot }, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.delete("/api/rooms/:id/auth/directories", async (c) => {
  const roomId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const dirPath =
    typeof body?.path === "string"
      ? body.path.trim()
      : (c.req.query("path") || "").trim();
  if (!dirPath) return c.json({ error: "path is required" }, 400);
  try {
    const { room, snapshot } = engine.updateRoomAuth(roomId, { removeDirectory: dirPath });
    emitRoomUpdated(room);
    return c.json({ room, snapshot });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.get("/api/auth/pending", (c) => {
  const roomId = c.req.query("roomId") || undefined;
  return c.json({ pending: engine.authManager.listPending(roomId) });
});

app.post("/api/auth/pending/:requestId/resolve", async (c) => {
  const requestId = c.req.param("requestId");
  const body = await c.req.json();
  const decision = String(body?.decision || "deny") as ApprovalDecision;
  if (!["allow_once", "allow_session", "allow_always", "deny"].includes(decision)) {
    return c.json({ error: "Invalid approval decision" }, 400);
  }
  const targetRoomId = engine.authManager
    .listPending()
    .find((r) => r.requestId === requestId)?.roomId;
  const resolved = engine.authManager.resolveRequest(requestId, decision);
  if (!resolved) {
    return c.json({ ok: false, error: "授权请求已过期或已处理" }, 404);
  }
  const updatedRoom = targetRoomId ? kernel.getRoom(targetRoomId) : null;
  if (updatedRoom) {
    emitRoomUpdated(updatedRoom);
  }
  return c.json({
    ok: true,
    requestId,
    decision,
    policy: engine.authManager.getPolicy(),
    pending: engine.authManager.listPending(),
    ...(updatedRoom ? { room: updatedRoom } : {}),
    ...(targetRoomId ? { roomAuth: engine.getRoomAuthSnapshot(targetRoomId) ?? undefined } : {}),
  });
});

const bindHost = (process.env.TEDCUB_HOST || "127.0.0.1").trim() || "127.0.0.1";
const lanListenerManager = new LanListenerManager({
  fetch: app.fetch,
  port,
  mainBindHost: bindHost,
  logger: console,
});

function buildLanStatusResponse(isLoopback: boolean, authenticated: boolean) {
  const cfg = lanAccess.getConfig();
  if (!authenticated) {
    return {
      ok: true,
      enabled: cfg.enabled,
      authenticated: false,
      isLoopback: false,
      requiresAuth: true,
    };
  }
  if (isLoopback && cfg.enabled) {
    lanListenerManager.sync(true);
  }
  return {
    ok: true,
    enabled: cfg.enabled,
    authenticated: true,
    isLoopback,
    requiresAuth: false,
    port,
    sleepGuardMode: cfg.sleepGuardMode,
    sleepGuardIdleMinutes: cfg.sleepGuardIdleMinutes,
    sleepGuard: sleepGuard.getSnapshot(),
    ...(isLoopback
      ? {
          passcode: cfg.passcode,
          customRemoteUrl: cfg.customRemoteUrl,
          endpoints: lanAccess.buildEndpoints(port),
          listener: lanListenerManager.getStatus(),
        }
      : {}),
  };
}

app.get("/api/lan/status", (c) => {
  const isLoopback = isLocalDesktopRequest(c);
  const isAuthed =
    isLoopback ||
    lanAccess.isRequestAuthenticated({
      cookieHeader: c.req.header("cookie"),
      authorizationHeader: c.req.header("authorization"),
      passcodeHeader: c.req.header("x-tedcub-lan-code"),
    });
  return c.json(buildLanStatusResponse(isLoopback, isAuthed));
});

app.post("/api/lan/config", async (c) => {
  if (!isLocalDesktopRequest(c)) {
    return c.json({ error: "Only desktop localhost can modify LAN settings" }, 403);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    enabled?: boolean;
    sleepGuardMode?: GlobalSleepGuardMode;
    sleepGuardIdleMinutes?: number;
    customRemoteUrl?: string;
  };
  let nextCustomRemoteUrl: string | undefined;
  if (body.customRemoteUrl !== undefined) {
    const norm = normalizeCustomRemoteUrl(body.customRemoteUrl);
    if (norm.error) {
      return c.json({ ok: false, error: norm.error }, 400);
    }
    nextCustomRemoteUrl = norm.value;
  }
  const updated = lanAccess.updateConfig({
    enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
    sleepGuardMode:
      body.sleepGuardMode === "off" ||
      body.sleepGuardMode === "ac-only" ||
      body.sleepGuardMode === "always"
        ? body.sleepGuardMode
        : undefined,
    sleepGuardIdleMinutes:
      typeof body.sleepGuardIdleMinutes === "number" && Number.isFinite(body.sleepGuardIdleMinutes)
        ? body.sleepGuardIdleMinutes
        : undefined,
    ...(nextCustomRemoteUrl !== undefined ? { customRemoteUrl: nextCustomRemoteUrl } : {}),
  });
  lanListenerManager.sync(updated.enabled);
  sleepGuard.recordActivity();
  return c.json(buildLanStatusResponse(true, true));
});

app.post("/api/lan/rotate", (c) => {
  if (!isLocalDesktopRequest(c)) {
    return c.json({ error: "Only desktop localhost can rotate LAN passcode" }, 403);
  }
  lanAccess.rotatePasscode();
  lanLoginLimiter.resetAll();
  return c.json(buildLanStatusResponse(true, true));
});

app.post("/api/lan/login", async (c) => {
  const isLoopback = isLocalDesktopRequest(c);
  if (!isLoopback && !lanAccess.getConfig().enabled) {
    return c.json({ ok: false, error: "LAN access is disabled" }, 403);
  }
  const clientKey = extractClientKeyForRateLimit({
    remoteAddress: getRemoteAddressFromContext(c),
    getHeader: (name) => c.req.header(name),
  });
  if (!isLoopback) {
    const gate = lanLoginLimiter.check(clientKey);
    if (!gate.allowed) {
      c.header("Retry-After", String(gate.retryAfterSec));
      return c.json(
        {
          ok: false,
          rateLimited: true,
          retryAfterSec: gate.retryAfterSec,
          error: `尝试次数过多，请在 ${gate.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    passcode?: string;
    pairToken?: string;
  };
  const ok =
    (typeof body.pairToken === "string" && lanAccess.verifyPairingToken(body.pairToken)) ||
    (typeof body.passcode === "string" && lanAccess.verifyPasscode(body.passcode));
  if (!ok) {
    if (!isLoopback) {
      const failState = lanLoginLimiter.recordFailure(clientKey);
      if (failState.locked) {
        c.header("Retry-After", String(failState.retryAfterSec));
        return c.json(
          {
            ok: false,
            rateLimited: true,
            retryAfterSec: failState.retryAfterSec,
            error: `连续输错次数过多，已暂时锁定，请在 ${failState.retryAfterSec} 秒后重试`,
          },
          429,
        );
      }
    }
    return c.json({ ok: false, error: "访问码错误，请核对电脑端常规设置中的 6 位访问码" }, 401);
  }
  if (!isLoopback) {
    lanLoginLimiter.recordSuccess(clientKey);
  }
  sleepGuard.recordActivity();
  const cookieVal = encodeURIComponent(lanAccess.issueSessionCookieValue());
  const secureFlag = isRequestHttps(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${LAN_SESSION_COOKIE_NAME}=${cookieVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secureFlag}`,
  );
  return c.json({ ok: true, authenticated: true });
});

app.post("/api/lan/logout", (c) => {
  const secureFlag = isRequestHttps(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${LAN_SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
  );
  return c.json({ ok: true });
});

// ==================== Static Web UI Hosting (Standalone Desktop Shell Mode) ====================

const webDistDir = path.resolve(prototypeRoot, "packages/web-chat/dist");
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

const STATIC_ASSET_404_EXTS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".map",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".ico",
  ".gif",
  ".mp3",
  ".m4a",
  ".wav",
  ".ogg",
  ".mp4",
  ".mov",
  ".woff2",
  ".woff",
]);

app.get("*", (c) => {
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "Not Found" }, 404);
  }
  if (!fs.existsSync(webDistDir)) {
    return c.text(
      "Tedcub web-chat/dist not built yet. Run `npm run build:web` or use Vite dev server.",
      503,
    );
  }
  const relPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
  const resolved = path.resolve(webDistDir, relPath);
  const reqExt = path.extname(relPath).toLowerCase();
  const resolvedExists =
    resolved.startsWith(webDistDir) && fs.existsSync(resolved) && fs.statSync(resolved).isFile();

  // Never serve index.html as a fallback for missing audio/media/JS/CSS assets
  if (!resolvedExists && (relPath.startsWith("sounds/") || relPath.startsWith("assets/") || STATIC_ASSET_404_EXTS.has(reqExt))) {
    return c.text("Not Found", 404);
  }

  const safePath = resolvedExists ? resolved : path.join(webDistDir, "index.html");
  if (!fs.existsSync(safePath)) {
    return c.text("index.html not found", 404);
  }
  const ext = path.extname(safePath).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  const isHashedAsset = relPath.startsWith("assets/") && ext !== ".html";
  const cacheControl = isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache";
  const fileStat = fs.statSync(safePath);
  const content = fs.readFileSync(safePath);
  const total = content.byteLength;
  const rangeHeader = c.req.header("range");

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${total}` },
      });
    }
    const startRaw = match[1];
    const endRaw = match[2];
    let start = startRaw ? Number.parseInt(startRaw, 10) : 0;
    let end = endRaw ? Number.parseInt(endRaw, 10) : total - 1;
    if (!startRaw && endRaw) {
      const suffixLen = Number.parseInt(endRaw, 10);
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${total}` },
      });
    }
    end = Math.min(end, total - 1);
    const slice = content.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        "Content-Type": mime,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(slice.byteLength),
        "Cache-Control": cacheControl,
      },
    });
  }

  const compressed = staticCompression.compress({
    cacheKey: `${safePath}:${fileStat.mtimeMs}:${fileStat.size}`,
    ext,
    content,
    acceptEncoding: c.req.header("accept-encoding"),
  });
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "Content-Length": String(compressed.body.byteLength),
    "Cache-Control": cacheControl,
  };
  if (compressed.compressible) {
    headers["Vary"] = "Accept-Encoding";
  }
  if (compressed.encoding) {
    headers["Content-Encoding"] = compressed.encoding;
  } else {
    headers["Accept-Ranges"] = "bytes";
  }

  return new Response(new Uint8Array(compressed.body), {
    status: 200,
    headers,
  });
});

const httpServer = serve({ fetch: app.fetch, port, hostname: bindHost }, (info) => {
  quotaMonitor.start();
  engine.setLocalMcpEndpoint({
    url: `http://127.0.0.1:${info.port}/api/mcp`,
    authToken: mcpAuthToken,
  });
  schedulerRunner.start();
  lanListenerManager.sync(lanAccess.getConfig().enabled);
  sleepGuard.sync();
  const hub = kernel.getHubSnapshot();
  const core = kernel.getUpstreamCoreStatus();
  const authPolicy = engine.authManager.getPolicy();
  console.log(`Tedcub Core server running at http://127.0.0.1:${info.port}`);
  console.log(`Tedcub MCP Bridge: http://127.0.0.1:${info.port}/api/mcp (Bearer token active)`);
  console.log(
    `Auth Policy: ${authPolicy.preset} (${authPolicy.sandboxMode} / ${authPolicy.approvalPolicy}, ${authPolicy.allowedDirectories.length} dirs)`,
  );
  console.log(
    `SOP Core: ${core.available ? `v${core.version} (${core.mode}${core.commitSha ? ` @${core.commitSha}` : ""})` : "fallback"}`,
  );
  console.log(
    `SOP Hub: ${hub.connected ? `${hub.hubName} (${hub.nodes.length} nodes, ${hub.trails.length} trails)` : "sandbox-only"}`,
  );
});

// Disable Node.js default 5-minute requestTimeout so long-running SSE agent turns (up to 15m)
// are never severed mid-stream by the HTTP transport layer.
if ("requestTimeout" in httpServer) {
  (httpServer as { requestTimeout: number }).requestTimeout = 0;
}
if ("timeout" in httpServer) {
  (httpServer as { timeout: number }).timeout = 0;
}

let shutdownStarted = false;
function handleGracefulShutdown(signal: string, exitCode = 0): void {
  if (shutdownStarted) return;
  shutdownStarted = true;
  quotaMonitor.close();
  stopPeriodicWhitelistReaper();
  schedulerRunner.stop();
  workflowRunner.dispose();
  lanListenerManager.dispose();
  sleepGuard.dispose();
  iosSimulatorPlugin.disposeSync();
  coreCapabilities.dispose();
  const stoppedServices = stopAllManagedServicesSync();
  if (stoppedServices.length > 0) {
    console.log(`[ServiceLifecycle] shutdown (${signal}) stopped managed services=[${stoppedServices.join(",")}]`);
  }
  const res = engine.terminateAllExecutions(`server_shutdown:${signal}`, true);
  if (res.terminatedExecutions > 0 || res.abortedControllers > 0) {
    console.log(
      `[ProcessGuard] shutdown (${signal}) cleaned controllers=${res.abortedControllers} execs=${res.terminatedExecutions} pids=[${res.killedPids.join(",")}]`,
    );
  }
  try {
    httpServer.close();
  } catch {
    // ignore
  }
  try {
    kernel.dispose();
  } catch {
    // ignore
  }
  process.exit(exitCode);
}

process.once("SIGINT", () => handleGracefulShutdown("SIGINT"));
process.once("SIGTERM", () => handleGracefulShutdown("SIGTERM"));
