import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type RoomAuthState,
  type SopKernel,
  type ThinkingEffort,
  type VirtualRoom,
  type WorkflowBotInterventionRecord,
  type WorkflowBotInterventionTrigger,
  type WorkflowDeliveryP2Item,
  type WorkflowDeliveryPolicy,
  type WorkflowDeliveryState,
  type WorkflowDeliveryStatus,
  type WorkflowFailureCategory,
  type WorkflowGateAuthority,
  type WorkflowGateChoice,
  type WorkflowGateDecidedBy,
  type WorkflowGateDecision,
  type WorkflowGateKind,
  type WorkflowGateState,
  type WorkflowLongTaskRecord,
  type WorkflowModelCandidate,
  type WorkflowProfilesFile,
  type WorkflowReviewOutput,
  type WorkflowReviewRecord,
  type WorkflowRunState,
  type WorkflowRunView,
  type WorkflowSkillMode,
  type WorkflowStageAttempt,
  type WorkflowStageId,
  type WorkflowStageRuntimeState,
  type WorkflowStageSkillsInput,
  type WorkflowStreamEvent,
  workflowDeliveryStatus,
} from "@chat-sop/sop-kernel";
import { getReadOnlyWorkflowCliError, isReadOnlyWorkflowRoom, type ChatSopEngine, type WorkflowToolHost } from "@chat-sop/harness-pi";
import { createDeniedPathMatcher, createPresetPolicy, DEFAULT_DENIED_PATHS, evaluatePolicy } from "@chat-sop/harness-auth";
import type { ActiveTurnHub } from "./active-turns.js";
import {
  buildSwitchCandidateSuggestions,
  classifyWorkflowTurnFailure,
  formatFailureCategoryLabel,
} from "./workflow-diagnostics.js";
import {
  analyzeRoundEvolution,
  BOT_INTERVENTION_CHOICES,
  BOT_CLOSE_CHOICES,
  interventionTriggers,
  normalizedLocations,
  persistentCoreBlockers,
  blockingFindings,
  checkAndReopenOnBotOverreach,
  DEFAULT_MAX_BOT_AUTO_GATE_ROUNDS,
  DEFAULT_MAX_BOT_AUTO_HOST_RE_REVIEWS,
  DEFAULT_MAX_BOT_AUTO_HANDOFF_RETRIES,
  DEFAULT_MAX_BOT_AUTO_LONG_TASK_CONTINUES,
  evaluateHandoffGateAuthority,
  evaluateHostVerificationGateAuthority,
  evaluateLongTaskInputAuthority,
  evaluateLongTaskLimitAuthority,
  evaluateReviewGateAuthority,
  evaluateSwitchGateAuthority,
  matchRoundFindings,
  normalizeQuotaCount,
  renderEvolutionSummary,
  runWorkflowRetrospective,
} from "./workflow-governance.js";
import {
  cleanupOwnedLongTasks,
  launchWorkflowLongTask,
  probeWorkflowLongTask,
  resolveLongTaskTargets,
  stopSingleOwnedLongTask,
  WorkflowLongTaskDispatchError,
  WorkflowLongTaskSandboxError,
} from "./workflow-longtask.js";
import {
  formatResolvedSkillsAudit,
  injectStageSkillBlock,
  renderStageSkillBlock,
  resolveWorkflowStageSkills,
  type SkillSearchDir,
} from "./workflow-skills.js";
import {
  loadOrInitWorkflowProfiles,
  ProviderConcurrencyGate,
  readWorkflowProfilesFile,
  resolveStageCandidateChain,
  resolveWorkflowProfilesPath,
  resolveWorkflowStagePreset,
  validateProfileAgainstEnabledModes,
  WORKFLOW_STAGE_ORDER,
} from "./workflow-profiles.js";
import {
  extractReviewJsonFromText,
  formatReviewFindingsForRepair,
  formatReviewHumanSummary,
  validateAndNormalizeReviewOutput,
} from "./workflow-review.js";
import {
  MAX_REVIEW_LOOPBACK_URLS,
  parseReviewLoopbackUrl,
  probeWorkflowReviewUrl,
  WorkflowStartConflictError,
  type LoopbackRequest,
} from "./workflow-http.js";
import {
  DEFAULT_INTERVENTION_ROUND,
  DEFAULT_MAX_BOT_INTERVENTIONS,
  DEFAULT_MAX_TOTAL_REPAIR_ROUNDS,
  DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS,
  DEFAULT_SHARED_CONTRACT_PATHS,
  isCurrentContractMirror,
  materializeContractSnapshot,
  mirrorCleanSharedContracts,
  regularFileDigest,
  safeWorktreePath,
  workflowContractOptions,
  workflowPathAllowed,
  writeContractArtifact,
} from "./workflow-contract.js";
import { interventionTestFiles, InterventionEditDenied, prepareInterventionEdits, restoreInterventionEdits, runInterventionTests } from "./workflow-intervention-edits.js";
import { sanitizeProjectSlug, WorkflowRunStore } from "./workflow-store.js";
import { captureDeliveryGitEvidence, deliveryError, verifyDeliveryCommits } from "./workflow-delivery-git.js";
import { WorkflowWorktreeHealth } from "./workflow-worktree-health.js";
import {
  canonicalProjectPath,
  WorktreeRequestError, worktreePathsOverlap,
} from "./workflow-worktree-git.js";
import {
  createWorkflowProposalResolver, deriveWorkflowShortTitle, formatWorkflowDisplayLabel, resolveWorkflowProposal,
  toWorkflowRunView, truncateWorkflowTitle,
} from "./workflow-proposal-resolver.js";
import {
  buildWorktreeDiffDigest,
  buildWorktreePath,
  cleanupWorktreesForRun,
  createStageWorktree,
  fingerprintWorktreeContents,
  listWorktreeChangedFiles,
  probeGitRepository,
  scanOverlappingWorktreeFiles,
} from "./workflow-worktree.js";

export interface WorkflowTurnExecutionRequest {
  runId: string;
  stage: WorkflowStageId;
  subRoomId: string;
  prompt: string;
  cwd: string;
  candidate: WorkflowModelCandidate;
  authPreset: "readonly" | "workspace" | "full-auto";
  signal: AbortSignal;
  onLive?: (patch: {
    status: "running" | "waiting_approval";
    liveText?: string;
    activeStepTitle?: string;
  }) => void;
}

export interface WorkflowTurnExecutionResult {
  ok: boolean;
  text: string;
  error?: string;
  aborted?: boolean;
}

export interface WorkflowRunnerDeps {
  kernel: SopKernel;
  dataDir: string;
  engine?: ChatSopEngine;
  activeTurnHub?: ActiveTurnHub;
  worktreeBaseDir?: string;
  /** Optional Tedcub repo root for resolving built-in skills (`<tedcubRoot>/skills`). */
  tedcubRoot?: string;
  /** Optional override for Hub lessons convergence root (default: `TEDCUB_HUB_LESSONS_DIR` or `~/文档/Tedcub/lessons`; `null` disables). */
  hubLessonsDir?: string | null;
  /** Optional override for skill search roots (primarily for unit tests). */
  skillSearchDirs?: SkillSearchDir[];
  /** Optional custom turn executor (used in unit/sandbox tests; defaults to `engine.sendMessage`). */
  executeTurn?: (req: WorkflowTurnExecutionRequest) => Promise<WorkflowTurnExecutionResult>;
  launchLongTask?: typeof launchWorkflowLongTask;
  cleanupLongTasks?: typeof cleanupOwnedLongTasks;
  materializeContractSnapshot?: typeof materializeContractSnapshot;
  mirrorCleanSharedContracts?: typeof mirrorCleanSharedContracts;
  runInterventionTests?: typeof runInterventionTests;
  controlPlanePorts?: ReadonlySet<number>;
  /** Optional transport override for isolated tests. */
  loopbackRequest?: LoopbackRequest;
  /** Optional enabled provider modes list for preflight validation. */
  getEnabledModes?: () => ReadonlySet<string>;
  /** Optional hook to notify UI/SSE when a room is created/updated/archived or receives messages. */
  onRoomMutated?: (roomId: string, room?: VirtualRoom) => void;
  onRoomMessagesUpdated?: (roomId: string, room?: VirtualRoom) => void;
  /**
   * Automatically resume runs that were interrupted mid-stage by a server restart.
   * Defaults to `true` when a real `engine` is wired and `false` for mock/store-only setups
   * unless explicitly specified.
   */
  autoResumeInterruptedRuns?: boolean;
  /** Delay in milliseconds before auto-resuming interrupted runs on startup (default 1500ms). */
  autoResumeDelayMs?: number;
  /** Optional hook to wake the project bot for a single controlled turn on bot-auto gates. */
  wakeProjectBotForGate?: (req: {
    projectRoomId: string;
    runId: string;
    gate: WorkflowGateState;
    quiet: boolean;
    prompt: string;
  }) => void;
}

export interface StartWorkflowRunInput {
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
  autoResumeAfterRestart?: boolean;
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

export interface WorkflowStreamEnvelope {
  id: number;
  event: WorkflowStreamEvent;
}

export type WorkflowStreamSubscriber = (envelope: WorkflowStreamEnvelope) => void;

const STAGE_LABEL_ZH: Record<WorkflowStageId, string> = {
  research: "调研",
  backend: "后端",
  frontend: "前端",
  review: "审阅",
  summary: "总结",
};

export function resolveDefaultHubLessonsDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env.TEDCUB_HUB_LESSONS_DIR || "").trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), "文档", "Tedcub", "lessons");
}

function shellQuoteArg(arg: string): string {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function isPathInside(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function validateExtraAllowedDirectories(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error("extraAllowedDirectories 必须为目录字符串数组。");
  if (!input.length) return [];
  const home = fs.realpathSync(os.homedir());
  const blocked = [
    "/etc", "/usr", "/bin", "/sbin", "/boot", "/proc", "/sys", "/dev", "/root", "/var",
    ...[".ssh", ".gnupg", ".aws", ".config", ".codex", ".claude", ".gemini", ".tedcub"]
      .map((dir) => path.join(home, dir)),
  ];
  return [...new Set(input.map((entry: unknown) => {
    if (typeof entry !== "string" || !path.isAbsolute(entry) || entry.split(path.sep).includes("..")) {
      throw new Error("extraAllowedDirectories 须为不含 .. 的绝对目录路径。");
    }
    const candidate = path.resolve(entry);
    if (candidate === home || blocked.some((root) => isPathInside(candidate, root) || isPathInside(root, candidate))) {
      throw new Error(`extraAllowedDirectories 禁止授权敏感目录：${candidate}`);
    }
    let real: string;
    try {
      real = fs.realpathSync(candidate);
      if (!fs.statSync(real).isDirectory()) throw new Error();
    } catch {
      throw new Error(`extraAllowedDirectories 路径不存在或不是目录：${candidate}`);
    }
    if (real !== candidate) {
      throw new Error(`extraAllowedDirectories 禁止符号链接路径：${candidate}`);
    }
    return real;
  }))];
}

function isDevelopmentStage(stage: WorkflowStageId): stage is "backend" | "frontend" {
  return stage === "backend" || stage === "frontend";
}

function longTaskBriefHint(runId: string, stage: WorkflowStageId): string {
  if (!isDevelopmentStage(stage)) return "本阶段只读，可用 status / list_longtasks 查看验证进度。";
  return `长任务隔离提示：预计超过 2 分钟的构建、测试、训练或压测任务，请优先调用 \`tedcub_workflow(action="start_longtask", runId="${runId}", stage="${stage}", command="...")\` 走 systemd --user 隔离并登记进 run 账本（可用 \`list_longtasks\` / \`stop_longtask\` 查询与停止自建任务），避免阻塞或遗留孤儿进程。`;
}

const STAGE_ROLE_ZH: Record<WorkflowStageId, string> = {
  research: "只读调研与接口契约设计",
  backend: "后端隔离开发与单测验证",
  frontend: "前端隔离开发与构建验证",
  review: "独立只读代码审阅与契约核查",
  summary: "提交前总审汇报整理",
};

const STAGE_SYSTEM_PROMPTS: Record<WorkflowStageId, string> = {
  research:
    "你是研发工作流的「前期调研」阶段执行者（只读模式）。只读取代码与文档，严禁修改文件或执行 git commit。请明确输出：1) 现状摸排与改动文件清单；2) 前后端接口契约（路径、方法、请求/响应字段、错误码）；3) 边界条件与验证命令。",
  backend:
    "你是研发工作流的「后端开发」阶段执行者。只能在分配给你的独立工作区内修改代码并运行后端测试。严禁执行 git commit、git merge、git push，也严禁改动主工作区或其他目录。",
  frontend:
    "你是研发工作流的「前端开发」阶段执行者。只能在分配给你的独立工作区内修改代码并运行前端类型检查/构建/测试。严禁执行 git commit、git merge、git push，也严禁改动主工作区或其他目录。",
  review:
    "你是研发工作流的「独立代码审阅」阶段执行者（只读模式）。严禁修改代码。请审阅前后端改动与接口契约，完成后必须调用 `tedcub_workflow_submit_review` 提交结构化审阅结论（或若工具不可用，在回复末尾输出一个合法的 ```json:workflow-review 代码块）。存在任意 P0/P1 时 verdict 必须为 CHANGES_REQUESTED。",
  summary:
    "你是研发工作流的「提交前总审总结」阶段执行者（只读模式）。严禁执行 git commit/merge/push。请整理一份人话三段式提交前总审报告，明确：改动摘要、各 worktree 路径与分支、验证结果、前后端文件重叠情况以及建议的合并顺序。",
};

const MAX_EVENT_BUFFER = 250;

function makeRunId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
  const rand = crypto.randomBytes(2).toString("hex");
  return `wf_${stamp}_${rand}`;
}

function shortRunId(runId: string): string {
  return runId.slice(-4);
}

function excerptText(text: string, max = 600): string {
  const clean = (text || "").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}…`;
}

function formatResearchContract(stage: WorkflowStageRuntimeState): string {
  const title = stage.contractVersion ? `接口契约（v${stage.contractVersion}）` : "接口契约";
  if (stage.contractText !== undefined) return `${title}：\n${stage.contractText}`;
  if (stage.latestOutputExcerpt) {
    return `${title}摘要（旧账本，请到调研子房查阅完整契约）：\n${stage.latestOutputExcerpt}`;
  }
  return `${title}：未记录，请参阅调研子房。`;
}

function createEmptyStageState(): WorkflowStageRuntimeState {
  return {
    status: "pending",
    activeSubRoomId: null,
    supersededSubRoomIds: [],
    attempts: [],
    latestOutputExcerpt: null,
    queueReason: null,
  };
}

type RepairEntryPoint = {
  kind: "repair";
  owners: Array<"contract" | "backend" | "frontend">;
  instruction?: string;
  includeNotes?: boolean;
  serialContractHandoff?: boolean;
};

type RunnerRunState = WorkflowRunState & { pausedRepair?: RepairEntryPoint };

const USER_PAUSE_ABORT = "workflow_paused_by_user";

interface RunExecutionContext {
  abortController: AbortController;
  running: boolean;
  settled?: Promise<void>;
  repair?: RepairEntryPoint;
  pausedStages?: Set<WorkflowStageId>;
}

interface WorkflowStopResult {
  ok: boolean;
  statusCode: number;
  message: string;
  run?: WorkflowRunState;
}

export interface WorkflowDeliveryWake {
  projectRoomId: string;
  runId: string;
  attemptId: string;
  prompt: string;
}

type DeliveryWakeKey = Pick<WorkflowDeliveryWake, "projectRoomId" | "runId" | "attemptId">;

type WorkflowDeliveryAction = "approve_and_merge" | "retry_merge" | "mark_merged" | "mark_discarded";

type WorkflowDeliveryReport = Parameters<WorkflowToolHost["reportDelivery"]>[0];

function validDeliveryText(value: unknown, maxLength = 4000): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length <= maxLength && !value.includes("\0"));
}

function validDeliveryCommits(value: unknown): value is string[] | undefined {
  return value === undefined || (Array.isArray(value) && value.length <= 16 &&
    value.every((hash) => typeof hash === "string" && /^[0-9a-f]{4,64}$/i.test(hash)));
}

function validDeliveryP2(value: unknown): value is WorkflowDeliveryP2Item[] | undefined {
  return value === undefined || (Array.isArray(value) && value.length <= 100 && value.every((item) =>
    item && typeof item === "object" && typeof item.findingSummary === "string" &&
    validDeliveryText(item.findingSummary, 1000) && item.findingSummary.trim() &&
    ["fixed", "deferred", "skipped"].includes(item.action) && validDeliveryText(item.note, 1000) &&
    Object.keys(item).every((key) => ["findingSummary", "action", "note"].includes(key))));
}

function initialDeliveryState(status: WorkflowDeliveryStatus, now: string): WorkflowDeliveryState {
  return {
    status, policy: "auto_p2_then_merge", approvedBy: null, approvedAt: null,
    mergeStartedAt: null, mergedAt: null, targetBranch: null, mergedCommits: [],
    p2Handled: [], verificationSummary: null, blockedReason: null, summary: null,
    updatedAt: now, updatedBy: "human",
  };
}

export class WorkflowRunner {
  private readonly deps: WorkflowRunnerDeps;
  private readonly store: WorkflowRunStore;
  private readonly profilesPath: string;
  private profilesFile: WorkflowProfilesFile;
  private readonly concurrencyGate: ProviderConcurrencyGate;
  private profilesWatcher?: fs.FSWatcher;
  private profilesReloadTimer?: ReturnType<typeof setTimeout>;
  private readonly runs = new Map<string, RunnerRunState>();
  readonly worktreeHealth: WorkflowWorktreeHealth;
  private readonly execContexts = new Map<string, RunExecutionContext>();
  private readonly pendingAutoResumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingLongTaskLaunches = new Map<string, Map<AbortController, {
    promise: Promise<unknown>;
    writableRoots: string[];
  }>>();
  private readonly interventionPauses = new Set<string>();
  private readonly interventionVerifications = new Set<string>();
  private readonly stoppingRuns = new Map<string, Promise<WorkflowStopResult>>();
  /** Pending tool-submitted review output keyed by review subRoomId. */
  private readonly pendingSubmittedReviews = new Map<
    string,
    { raw: Record<string, unknown>; normalized: WorkflowReviewOutput; blockingCount: number; noteCount: number; changesRequestedWithoutBlockers: boolean }
  >();
  private readonly subscribers = new Set<WorkflowStreamSubscriber>();
  private readonly eventBuffer: WorkflowStreamEnvelope[] = [];
  private nextEventId = 1;
  private globalRevision = 0;

  constructor(deps: WorkflowRunnerDeps) {
    this.deps = deps;
    this.worktreeHealth = new WorkflowWorktreeHealth(
      () => this.runs.values(), () => this.deniedPaths(), deps.worktreeBaseDir, (paths) => this.longTasksUseWorktrees(paths),
    );
    this.store = new WorkflowRunStore(deps.dataDir);
    this.profilesPath = resolveWorkflowProfilesPath(deps.dataDir);
    this.profilesFile = loadOrInitWorkflowProfiles(deps.dataDir);
    this.concurrencyGate = new ProviderConcurrencyGate(this.profilesFile.concurrencyLimits);

    const recovered = this.store.loadAllRunsForStartupRecovery();
    for (const run of recovered.runs) {
      this.runs.set(run.runId, run);
      if (run.revision > this.globalRevision) {
        this.globalRevision = run.revision;
      }
    }
    for (const run of recovered.runs) {
      if (run.status === "waiting_gate" || run.status === "paused") this.recoverInterventionVerification(run);
      this.restoreBotGatePolicy(run);
      if (run.status === "waiting_gate" && run.activeGate?.authority?.convergenceFuseTriggered &&
          (run.activeGate.authority.fuseSoftRetries ?? 0) >= 2) {
        void this.beginStop(run, "防烧光保险丝兜底止损").catch((error) =>
          console.warn(`[WorkflowRunner] Fuse stop recovery failed for ${run.runId}`, error));
        continue;
      }
      if (!run.longTasks?.some((task) => task.status === "running" && task.pendingUnitDescription)) continue;
      const recovery = run.status === "stopped"
        ? this.beginStop(run, run.pauseReason ?? undefined)
        : this.probeRunLongTasks(run.runId);
      void recovery.catch((error) => console.warn(`[WorkflowRunner] Long-task recovery failed for ${run.runId}`, error));
    }
    if (recovered.interruptedRunIds.length > 0) {
      const globalAutoResume =
        deps.autoResumeInterruptedRuns !== undefined
          ? deps.autoResumeInterruptedRuns
          : Boolean(deps.engine);
      const delayMs =
        typeof deps.autoResumeDelayMs === "number" && Number.isFinite(deps.autoResumeDelayMs) && deps.autoResumeDelayMs >= 0
          ? deps.autoResumeDelayMs
          : 1500;

      for (const runId of recovered.interruptedRunIds) {
        const run = this.runs.get(runId);
        if (!run || run.status !== "paused" || this.pendingInterventionVerification(run)) continue;
        const shouldAutoResume = globalAutoResume && run.options.autoResumeAfterRestart !== false;
        if (shouldAutoResume) {
          this.postMotherRoomNotice(
            run,
            `工作流 ${formatWorkflowDisplayLabel(run)} 因服务重启在「${run.currentStage || "执行中"}」阶段中断。\n\n依据：已从 run.yaml 恢复完整状态，原有阶段子房与 worktree 现场保持不动。\n\n下一步：系统将在 ${Math.max(1, Math.round(delayMs / 1000))} 秒后自动复核并接力继续（你也可随时点击「停止」）。`,
            "auto_resume_scheduled",
          );
          this.scheduleRestartAutoResume(runId, delayMs);
        } else {
          this.postMotherRoomNotice(
            run,
            `工作流 ${formatWorkflowDisplayLabel(run)} 因服务重启在「${run.currentStage || "执行中"}」阶段自动暂停。\n\n依据：已从 run.yaml 恢复完整状态，原有阶段子房与 worktree 现场保持不动。\n\n下一步：请在右侧「工作流」面板点击「恢复执行」继续，或点击「停止」保留现场。`,
            "paused_after_restart",
          );
        }
      }
    }
    this.watchProfilesFile();
    void Promise.resolve().then(() => this.worktreeHealth.reconcileTerminalWorktrees((run) => this.persistRun(run)))
      .catch((error) => console.warn("[WorkflowRunner] Worktree reconciliation failed", error));
  }

  private watchProfilesFile(): void {
    const filename = path.basename(this.profilesPath);
    try {
      const watcher = fs.watch(path.dirname(this.profilesPath), (_event, changedFilename) => {
        if (changedFilename !== filename || this.profilesWatcher !== watcher) return;
        clearTimeout(this.profilesReloadTimer);
        this.profilesReloadTimer = setTimeout(() => {
          this.profilesReloadTimer = undefined;
          this.getProfilesFile();
        }, 200);
        this.profilesReloadTimer.unref();
      });
      watcher.on("error", () => {
        console.warn(`[WorkflowRunner] Watch failed for ${this.profilesPath}, using on-demand reloads`);
        watcher.close();
        if (this.profilesWatcher === watcher) this.profilesWatcher = undefined;
      });
      this.profilesWatcher = watcher.unref();
    } catch {
      console.warn(`[WorkflowRunner] Could not watch ${this.profilesPath}, using on-demand reloads`);
    }
  }

  private scheduleRestartAutoResume(runId: string, delayMs: number): void {
    const existingTimer = this.pendingAutoResumeTimers.get(runId);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      this.pendingAutoResumeTimers.delete(runId);
      void this.performRestartAutoResume(runId);
    }, delayMs);
    timer.unref?.();
    this.pendingAutoResumeTimers.set(runId, timer);
  }

  private async performRestartAutoResume(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || run.status !== "paused" || run.pauseReason !== "server_restarted_mid_stage") {
      return;
    }
    if (run.longTasks && run.longTasks.length > 0) {
      await this.probeRunLongTasks(runId).catch(() => {});
      if (run.status !== "paused" || run.pauseReason !== "server_restarted_mid_stage") return;
    }
    const res = await this.resumeRun(runId);
    if (!res.ok) {
      this.postMotherRoomNotice(
        run,
        `工作流 ${formatWorkflowDisplayLabel(run)} 重启后自动接力未能启动，已保持暂停等待人工处理。\n\n依据：${res.message}\n\n下一步：解决冲突后可在右侧「工作流」面板点击「恢复执行」。`,
        "auto_resume_failed",
      );
    }
  }

  dispose(): void {
    this.profilesWatcher?.close();
    this.profilesWatcher = undefined;
    clearTimeout(this.profilesReloadTimer);
    this.profilesReloadTimer = undefined;
    for (const timer of this.pendingAutoResumeTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingAutoResumeTimers.clear();
  }

  getProfilesFile(): WorkflowProfilesFile {
    try {
      this.profilesFile = readWorkflowProfilesFile(this.profilesPath);
      this.concurrencyGate.updateLimits(this.profilesFile.concurrencyLimits);
    } catch {
      console.warn(`[WorkflowRunner] Could not read ${this.profilesPath}, retaining the last valid profiles`);
    }
    return this.profilesFile;
  }

  getConcurrencyGate(): ProviderConcurrencyGate {
    return this.concurrencyGate;
  }

  getGlobalRevision(): number {
    return this.globalRevision;
  }

  getRun(runId: string): WorkflowRunView | null {
    const run = this.runs.get(runId);
    return run ? toWorkflowRunView(run) : null;
  }

  listRuns(projectRoomId?: string): { revision: number; runs: WorkflowRunView[] } {
    const resolveProposal = createWorkflowProposalResolver();
    const list = Array.from(this.runs.values())
      .filter((r) => !projectRoomId || r.projectRoomId === projectRoomId)
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
      .map((r) => toWorkflowRunView(r, resolveProposal));
    return { revision: this.globalRevision, runs: list };
  }

  subscribe(
    fn: WorkflowStreamSubscriber,
    options?: { lastEventId?: number; projectRoomId?: string },
  ): () => void {
    if (typeof options?.lastEventId === "number" && Number.isFinite(options.lastEventId)) {
      const oldest = this.eventBuffer[0]?.id ?? this.nextEventId;
      if (options.lastEventId < oldest - 1) {
        const snap = this.listRuns(options.projectRoomId);
        fn({
          id: this.nextEventId - 1,
          event: {
            type: "workflow_snapshot",
            revision: snap.revision,
            runs: snap.runs,
          },
        });
      } else {
        for (const env of this.eventBuffer) {
          if (env.id <= options.lastEventId) continue;
          if (
            options.projectRoomId &&
            "projectRoomId" in env.event &&
            env.event.projectRoomId !== options.projectRoomId
          ) {
            continue;
          }
          fn(env);
        }
      }
    }
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  private emit(event: WorkflowStreamEvent): void {
    const envelope: WorkflowStreamEnvelope = {
      id: this.nextEventId++,
      event,
    };
    this.eventBuffer.push(envelope);
    if (this.eventBuffer.length > MAX_EVENT_BUFFER) {
      this.eventBuffer.splice(0, this.eventBuffer.length - MAX_EVENT_BUFFER);
    }
    for (const sub of this.subscribers) {
      try {
        sub(envelope);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private persistRun(run: WorkflowRunState, broadcastUpdate = true): void {
    run.revision = (run.revision || 0) + 1;
    run.updatedAt = new Date().toISOString();
    if (run.revision > this.globalRevision) {
      this.globalRevision = run.revision;
    } else {
      this.globalRevision += 1;
    }
    this.store.saveRun(run);
    if (broadcastUpdate) {
      this.emit({
        type: "workflow_run_updated",
        revision: this.globalRevision,
        runId: run.runId,
        projectRoomId: run.projectRoomId,
        run: toWorkflowRunView(run),
      });
    }
  }

  private static readonly ROUTINE_PROGRESS_EVENT_TAGS = new Set([
    "research_done",
    "dev_done",
    "auto_repair_started",
    "auto_resume_scheduled",
    "gate_switch_model",
  ]);

  private postMotherRoomNotice(run: WorkflowRunState, content: string, eventTag: string): void {
    const notificationMode = run.options.notificationMode ?? "quiet";
    if (
      notificationMode === "quiet" &&
      WorkflowRunner.ROUTINE_PROGRESS_EVENT_TAGS.has(eventTag)
    ) {
      return;
    }
    const motherRoom = this.deps.kernel.getRoom(run.projectRoomId);
    if (!motherRoom) return;
    try {
      const rec = this.deps.kernel.recordRoomMessage(run.projectRoomId, {
        role: "assistant",
        personaId: motherRoom.activePersonaId || motherRoom.personas[0]?.id,
        content,
        meta: {
          source: "workflow",
          runId: run.runId,
          workflowEvent: eventTag,
        },
      });
      this.deps.onRoomMessagesUpdated?.(run.projectRoomId, rec.room);
    } catch {
      // Non-fatal notification failure
    }
  }

  private hasActiveDirectWriteConflict(projectRoot: string, excludeRunId?: string): WorkflowRunState | null {
    const abs = path.resolve(projectRoot);
    for (const r of this.runs.values()) {
      if (r.runId === excludeRunId) continue;
      if (r.options.useWorktree) continue;
      if (path.resolve(r.projectRoot) !== abs) continue;
      if (
        r.status === "pending" ||
        r.status === "running" ||
        r.status === "waiting_gate" ||
        r.status === "paused"
      ) {
        return r;
      }
    }
    return null;
  }

  async startRun(input: StartWorkflowRunInput): Promise<WorkflowRunView> {
    const projectRoom = this.deps.kernel.getRoom(input.projectRoomId);
    if (!projectRoom) {
      throw new Error(`项目母房不存在：${input.projectRoomId}`);
    }
    if (projectRoom.subRoomOrigin === "workflow") {
      throw new Error("不能在工作流阶段子房内再嵌套启动工作流，请在项目母房启动。");
    }
    const projectRoot = path.resolve(input.projectRoot.trim());
    const task = input.task.trim();
    if (!task) {
      throw new Error("启动工作流必须提供非空的 task 描述。");
    }

    if (input.title !== undefined && typeof input.title !== "string") {
      throw new Error("工作流 title 必须是字符串。");
    }
    const proposalId = input.proposalId?.trim();
    const { proposalTitle } = resolveWorkflowProposal(proposalId);
    const title = truncateWorkflowTitle(input.title?.trim().replace(/\s+/g, " ") || "") ||
      deriveWorkflowShortTitle(task, proposalTitle);

    const profilesFile = this.getProfilesFile();
    const profileName = (input.profile || profilesFile.active || "default").trim();
    const profile = profilesFile.profiles[profileName];
    if (!profile) {
      throw new Error(
        `未找到工作流模板「${profileName}」，可用模板：${Object.keys(profilesFile.profiles).join("、")}`,
      );
    }

    const hostAccess = input.hostAccess ?? profile.hostAccess ?? false;
    if (typeof hostAccess !== "boolean") throw new Error("hostAccess 必须为布尔值。");
    const extraAllowedDirectories = validateExtraAllowedDirectories(
      input.extraAllowedDirectories ?? profile.extraAllowedDirectories,
    );
    const loopbackTargets = input.reviewLoopbackUrls === undefined ? profile.reviewLoopbackUrls : input.reviewLoopbackUrls;
    let reviewLoopbackUrls: string[] | undefined;
    if (loopbackTargets !== undefined) {
      if (!hostAccess) throw new Error("reviewLoopbackUrls 需要启用 hostAccess。");
      if (!Array.isArray(loopbackTargets) || loopbackTargets.length > MAX_REVIEW_LOOPBACK_URLS) {
        throw new Error(`reviewLoopbackUrls 必须为最多 ${MAX_REVIEW_LOOPBACK_URLS} 项的 URL 字符串数组。`);
      }
      reviewLoopbackUrls = [...new Set(loopbackTargets.map(
        (target) => parseReviewLoopbackUrl(target, this.deps.controlPlanePorts).href,
      ))];
    }

    const contractOptions = workflowContractOptions(projectRoot, {
      repairParallelMode: input.repairParallelMode,
      sharedContractPaths: input.sharedContractPaths,
      botInterventionAfterRound: input.botInterventionAfterRound,
      maxTotalRepairRounds: input.maxTotalRepairRounds,
      maxConsecutiveStagnantBotInterventions: input.maxConsecutiveStagnantBotInterventions,
      maxBotInterventions: input.maxBotInterventions,
    });
    const skipFrontend = Boolean(input.skipFrontend);
    const skipBackend = Boolean(input.skipBackend);
    if (skipFrontend && skipBackend) {
      throw new Error("skipFrontend 与 skipBackend 不能同时为 true。");
    }

    if (this.deps.getEnabledModes) {
      const enabled = this.deps.getEnabledModes();
      const check = validateProfileAgainstEnabledModes(profileName, profile, enabled, {
        skipFrontend,
        skipBackend,
        hostAccess,
        models: input.models,
      });
      if (!check.ok) {
        throw new Error(check.error);
      }
    }

    // Phase 2: resolve & validate dual-track stage skills deterministically BEFORE launching.
    const { skillMode, resolvedSkills } = resolveWorkflowStageSkills({
      profile,
      profileName,
      projectRoot,
      skillMode: input.skillMode,
      skills: input.skills,
      tedcubRoot: this.deps.tedcubRoot,
      searchDirs: this.deps.skillSearchDirs,
    });

    const baseRef = (input.baseRef || "HEAD").trim() || "HEAD";
    let useWorktree = input.useWorktree !== false;
    let worktreeDegradedReason: string | undefined;
    let baseCommit = "";

    if (useWorktree) {
      const probe = await probeGitRepository(projectRoot, baseRef);
      if (probe.isGit) {
        baseCommit = probe.baseCommit;
      } else {
        useWorktree = false;
        worktreeDegradedReason = probe.reason;
      }
    }

    if (!useWorktree) {
      const conflict = this.hasActiveDirectWriteConflict(projectRoot);
      if (conflict) {
        throw new WorkflowStartConflictError(
          `当前工作区 ${projectRoot} 已有非 worktree 活跃工作流 ${conflict.runId}（状态：${conflict.status}），为防止直接覆盖同一工作区已拒绝并发启动。请等待其结束、停止或启用 git worktree 模式。`,
        );
      }
    }

    const runId = makeRunId();
    const projectSlug = sanitizeProjectSlug(path.basename(projectRoot) || projectRoom.name);
    const now = new Date().toISOString();
    const maxRounds =
      typeof input.maxRounds === "number" && Number.isFinite(input.maxRounds) && input.maxRounds >= 0
        ? Math.min(20, Math.floor(input.maxRounds))
        : 5;

    const maxBotAutoGateRounds = normalizeQuotaCount(
      input.maxBotAutoGateRounds,
      DEFAULT_MAX_BOT_AUTO_GATE_ROUNDS,
    );
    const maxBotAutoHandoffRetries = normalizeQuotaCount(
      input.maxBotAutoHandoffRetries,
      input.gateMode === "human" ? 2 : DEFAULT_MAX_BOT_AUTO_HANDOFF_RETRIES,
    );
    const maxBotAutoLongTaskContinues = normalizeQuotaCount(
      input.maxBotAutoLongTaskContinues,
      input.gateMode === "human" ? 2 : DEFAULT_MAX_BOT_AUTO_LONG_TASK_CONTINUES,
    );

    const run: WorkflowRunState = {
      schemaVersion: 1,
      runId,
      revision: 0,
      ...(proposalId ? { proposalId } : {}),
      ...(title ? { title } : {}),
      ...(proposalTitle ? { proposalTitle } : {}),
      projectRoomId: input.projectRoomId,
      projectSlug,
      projectRoot,
      profileName,
      task,
      ...(input.constraints ? { constraints: input.constraints.trim() } : {}),
      options: {
        ...contractOptions,
        hostAccess,
        extraAllowedDirectories,
        ...(reviewLoopbackUrls === undefined ? {} : { reviewLoopbackUrls }),
        skipFrontend,
        skipBackend,
        useWorktree,
        ...(worktreeDegradedReason ? { worktreeDegradedReason } : {}),
        baseRef,
        maxRounds,
        gateMode: input.gateMode === "human" ? "human" : "bot-auto",
        notificationMode: input.notificationMode === "verbose" ? "verbose" : "quiet",
        ...(input.autoResumeAfterRestart !== undefined
          ? { autoResumeAfterRestart: input.autoResumeAfterRestart }
          : {}),
        maxBotAutoGateRounds,
        maxBotAutoHostReReviews: normalizeQuotaCount(
          input.maxBotAutoHostReReviews ?? profile.maxBotAutoHostReReviews,
          input.gateMode === "human" ? 3 : DEFAULT_MAX_BOT_AUTO_HOST_RE_REVIEWS,
        ),
        maxBotAutoHandoffRetries,
        maxBotAutoLongTaskContinues,
        skillMode,
        ...(input.skills ? { skills: input.skills } : {}),
        ...(input.models ? { models: input.models } : {}),
      },
      status: "running",
      pauseReason: null,
      currentStage: "research",
      currentRound: 0,
      autoRoundsUsed: 0,
      extraBotAutoRepairsUsed: 0,
      operationalCounters: {
        botInterventionsUsed: 0,
        consecutiveStagnantBotInterventions: 0,
        botAutoHostReReviewsUsed: 0,
        botAutoHandoffRetriesUsed: 0,
        botAutoLongTaskContinuesUsed: 0,
      },
      resolvedSkills,
      botInterventions: [],
      contractMirrors: [],
      longTasks: [],
      retrospective: null,
      worktrees: {
        backend: null,
        frontend: null,
      },
      stages: {
        research: createEmptyStageState(),
        backend: skipBackend
          ? { ...createEmptyStageState(), status: "skipped" }
          : createEmptyStageState(),
        frontend: skipFrontend
          ? { ...createEmptyStageState(), status: "skipped" }
          : createEmptyStageState(),
        review: createEmptyStageState(),
        summary: createEmptyStageState(),
      },
      reviews: [],
      activeGate: null,
      gateDecisions: [],
      finalReview: {
        summarySubRoomId: null,
        summaryExcerpt: null,
        overlappingFiles: [],
        finalizedBy: null,
        finalizedAt: null,
      },
      createdAt: now,
      updatedAt: now,
    };

    if (useWorktree) {
      const roles = (["backend", "frontend"] as const).filter((role) => role === "backend" ? !skipBackend : !skipFrontend);
      const release = this.worktreeHealth.reserve(
        roles.map((role) => buildWorktreePath(projectSlug, runId, role, this.deps.worktreeBaseDir)),
      );
      try {
        if (!skipBackend) {
          run.worktrees.backend = await createStageWorktree({
            projectRoot,
            projectSlug,
            runId,
            role: "backend",
            baseCommit,
            worktreeBaseDir: this.deps.worktreeBaseDir,
          });
        }
        if (!skipFrontend) {
          run.worktrees.frontend = await createStageWorktree({
            projectRoot,
            projectSlug,
            runId,
            role: "frontend",
            baseCommit,
            worktreeBaseDir: this.deps.worktreeBaseDir,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        run.status = "waiting_gate";
        run.currentStage = null;
        run.activeGate = {
          gateId: `gate-wt-${runId.slice(-4)}`,
          round: 0,
          reason: `创建独立 git worktree 失败：${msg}`,
          humanOnly: true,
          recommendedChoice: "stop",
          allowedChoices: ["stop"],
          summary: `worktree 初始化异常：${msg}`,
          blockingCount: 1,
          noteCount: 0,
          openedAt: new Date().toISOString(),
        };
        this.runs.set(run.runId, run);
        this.persistRun(run);
        this.emit({
          type: "workflow_gate_opened",
          revision: this.globalRevision,
          runId: run.runId,
          projectRoomId: run.projectRoomId,
          gate: structuredClone(run.activeGate),
        });
        return toWorkflowRunView(run);
      } finally {
        release();
      }
    }

    this.runs.set(run.runId, run);
    this.persistRun(run);

    this.launchPipelineLoop(run.runId, "research");
    return toWorkflowRunView(run);
  }

  private launchPipelineLoop(
    runId: string,
    entryPoint:
      | "research"
      | "dev"
      | "review"
      | "summary"
      | RepairEntryPoint,
    pausedStages?: Set<WorkflowStageId>,
  ): void {
    if (this.runs.get(runId)?.status !== "running") return;
    const existing = this.execContexts.get(runId);
    if (existing?.running) return;
    const ctx: RunExecutionContext = {
      abortController: new AbortController(),
      running: true,
      pausedStages,
    };
    this.execContexts.set(runId, ctx);
    ctx.settled = this.runPipeline(runId, entryPoint, ctx).finally(() => {
      ctx.running = false;
      if (this.execContexts.get(runId) === ctx) {
        this.execContexts.delete(runId);
      }
    });
  }

  /** Wait helper primarily for deterministic tests and CLI tooling. */
  async waitForSettled(runId: string, timeoutMs = 30_000): Promise<WorkflowRunState | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const run = this.runs.get(runId);
      const ctx = this.execContexts.get(runId);
      if (
        run &&
        !ctx?.running &&
        (run.status === "waiting_gate" ||
          run.status === "awaiting_final_review" ||
          run.status === "paused" ||
          run.status === "done" ||
          run.status === "stopped" ||
          run.status === "failed")
      ) {
        return toWorkflowRunView(run);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return this.getRun(runId);
  }

  private resolveStagePreset(run: WorkflowRunState, stage: WorkflowStageId): RoomAuthState["preset"] {
    const template = this.getProfilesFile().profiles[run.profileName]?.stages[stage];
    return resolveWorkflowStagePreset(stage, template?.authPreset, run.options.hostAccess === true);
  }

  private buildStageAuthState(run: WorkflowRunState, stage: WorkflowStageId): RoomAuthState {
    const development = isDevelopmentStage(stage);
    const hostAccess = run.options.hostAccess === true;
    const preset = this.resolveStagePreset(run, stage);
    const roots = development
      ? [this.resolveStageCwd(run, stage)]
      : [run.projectRoot, run.worktrees.backend?.path, run.worktrees.frontend?.path];
    if ((development && preset !== "readonly") || (stage === "review" && hostAccess)) {
      roots.push(...this.stageExtraDirectories(run, stage));
    }
    return {
      preset,
      capabilities: {
        read: "allow",
        edit: preset === "readonly" ? "deny" : "allow",
        bash: preset === "readonly" ? "deny" : "allow",
        web: "allow",
        mcp: "allow",
        external_directory: preset === "full-auto" ? "allow" : "deny",
        orchestrate: "deny",
      },
      allowedDirectories: [...new Set(roots.filter((dir): dir is string => Boolean(dir)))],
      autoBindFocusDir: false,
      updatedAt: new Date().toISOString(),
    };
  }

  private stageExtraDirectories(run: WorkflowRunState, stage: WorkflowStageId): string[] {
    const backend = stage === "frontend" ? run.worktrees.backend?.path : undefined;
    return validateExtraAllowedDirectories(run.options.extraAllowedDirectories).filter((root) =>
      !backend || (!isPathInside(backend, root) && !isPathInside(root, backend)));
  }

  private resolveStageCwd(run: WorkflowRunState, stage: WorkflowStageId): string {
    if (stage === "backend" && run.worktrees.backend?.path) {
      return run.worktrees.backend.path;
    }
    if (stage === "frontend" && run.worktrees.frontend?.path) {
      return run.worktrees.frontend.path;
    }
    return run.projectRoot;
  }

  private resolveStageWorktreeBranch(run: WorkflowRunState, stage: WorkflowStageId): string | undefined {
    if (stage === "backend") return run.worktrees.backend?.branch;
    if (stage === "frontend") return run.worktrees.frontend?.branch;
    return undefined;
  }

  private ensureOrAlignStageSubRoom(
    run: WorkflowRunState,
    stage: WorkflowStageId,
    candidate: WorkflowModelCandidate,
    attempt: number,
    forceNew = false,
  ): VirtualRoom {
    const st = run.stages[stage];
    const worktreePath = this.resolveStageCwd(run, stage);
    const worktreeBranch = this.resolveStageWorktreeBranch(run, stage);
    const authState = this.buildStageAuthState(run, stage);

    if (!forceNew && st.activeSubRoomId) {
      const existing = this.deps.kernel.getRoom(st.activeSubRoomId);
      if (existing && existing.subRoomOrigin === "workflow" && !existing.archived) {
        const drifted =
          existing.preferredLlm?.mode !== candidate.mode ||
          existing.preferredLlm?.model !== candidate.model ||
          existing.preferredLlm?.effort !== candidate.effort ||
          existing.workflowMeta?.worktreePath !== worktreePath ||
          existing.authState?.preset !== authState.preset ||
          JSON.stringify(existing.authState?.capabilities) !== JSON.stringify(authState.capabilities) ||
          JSON.stringify(existing.authState?.allowedDirectories) !== JSON.stringify(authState.allowedDirectories);
        if (drifted) {
          const updated = this.deps.kernel.updateWorkflowSubRoom(existing.id, {
            preferredLlm: { ...candidate },
            authState,
            workflowMeta: {
              worktreePath,
              worktreeBranch,
              assignedModel: { ...candidate },
            },
          });
          if (updated) {
            this.deps.onRoomMutated?.(updated.id, updated);
            return updated;
          }
        }
        return existing;
      }
    }

    const oldRoomId = st.activeSubRoomId;
    const title = `[${STAGE_LABEL_ZH[stage]}] ${truncateWorkflowTitle(toWorkflowRunView(run).displayTitle, 14)} · #${shortRunId(run.runId)}${attempt > 1 ? ` (接替#${attempt})` : ""}`;
    const profiles = this.getProfilesFile();
    const stageTmpl = profiles.profiles[run.profileName]?.stages[stage];
    const systemPrompt = [STAGE_SYSTEM_PROMPTS[stage], stageTmpl?.systemPrompt]
      .filter(Boolean)
      .join("\n\n");

    const created = this.deps.kernel.createWorkflowStageSubRoom({
      projectRoomId: run.projectRoomId,
      runId: run.runId,
      stage,
      attempt,
      title,
      role: STAGE_ROLE_ZH[stage],
      systemPrompt,
      authState,
      worktreePath,
      worktreeBranch,
      assignedModel: { ...candidate },
    });

    if (oldRoomId && oldRoomId !== created.id) {
      const superseded = this.deps.kernel.updateWorkflowSubRoom(oldRoomId, {
        workflowMeta: {
          status: "superseded",
          replacedByRoomId: created.id,
        },
      });
      if (!st.supersededSubRoomIds.includes(oldRoomId)) {
        st.supersededSubRoomIds.push(oldRoomId);
      }
      if (superseded) {
        this.deps.onRoomMutated?.(superseded.id, superseded);
      }
    }

    st.activeSubRoomId = created.id;
    this.deps.onRoomMutated?.(created.id, created);
    return created;
  }

  private async runEngineTurn(req: WorkflowTurnExecutionRequest): Promise<WorkflowTurnExecutionResult> {
    const accessError = req.authPreset === "readonly" ? getReadOnlyWorkflowCliError(req.candidate.mode) : undefined;
    if (accessError) return { ok: false, text: "", error: accessError };
    if (this.deps.executeTurn) {
      return await this.deps.executeTurn(req);
    }
    if (!this.deps.engine) {
      return { ok: false, text: "", error: "ChatSopEngine 未配置" };
    }
    const hubRun = this.deps.activeTurnHub
      ? this.deps.activeTurnHub.createRun(
          req.subRoomId,
          req.prompt,
          undefined,
          req.candidate.model || req.candidate.mode,
          { source: "dispatch" },
        )
      : null;
    try {
      const res = await this.deps.engine.sendMessage(
        req.subRoomId,
        req.prompt,
        (ev) => {
          if (hubRun) {
            this.deps.activeTurnHub?.pushEvent(hubRun, ev);
          }
          if (ev.type === "status") {
            req.onLive?.({ status: "running", activeStepTitle: ev.text });
          } else if (ev.type === "delta") {
            req.onLive?.({ status: "running", liveText: ev.text });
          } else if (ev.type === "step_upsert" && ev.step.state === "active") {
            req.onLive?.({ status: "running", activeStepTitle: ev.step.title });
          } else if (ev.type === "interactive_prompt") {
            req.onLive?.({ status: "waiting_approval", activeStepTitle: "等待交互确认" });
          }
        },
        {
          signal: req.signal,
          cwdOverride: req.cwd,
          llmOverride: {
            mode: req.candidate.mode as never,
            model: req.candidate.model,
            ...(req.candidate.baseUrl ? { baseUrl: req.candidate.baseUrl } : {}),
            effort: req.candidate.effort,
          },
          initialAuthPreset: req.authPreset,
        },
      );
      if (res.aborted) {
        return { ok: false, text: res.assistantMessage?.content || "", aborted: true, error: "aborted" };
      }
      return {
        ok: true,
        text: res.assistantMessage?.content || "",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (hubRun) {
        this.deps.activeTurnHub?.failRun(hubRun, msg);
      }
      return {
        ok: false,
        text: "",
        error: msg,
      };
    } finally {
      if (hubRun) {
        this.deps.activeTurnHub?.markRunSettled(hubRun);
      }
    }
  }

  /**
   * Executes one stage turn with candidate-chain failover, same-model retries,
   * attempt+1 replacement sub-room handoff, and per-provider concurrency gating.
   */
  private async executeStageWithFailover(
    run: WorkflowRunState,
    stage: WorkflowStageId,
    prompt: string,
    ctx: RunExecutionContext,
    options?: {
      onSuccess?: () => void;
      /** Optional validator for structured outputs (e.g., review stage). */
      validateResult?: (
        subRoomId: string,
        text: string,
      ) => Promise<
        | { ok: true; value: unknown }
        | { ok: false; correctionPrompt?: string; error: string }
      >;
    },
  ): Promise<
    | { ok: true; subRoomId: string; text: string; validated?: unknown }
    | {
        ok: false;
        error: string;
        aborted?: boolean;
        exhausted?: boolean;
        failedStage?: WorkflowStageId;
        triedCandidates?: WorkflowModelCandidate[];
        lastFailureCategory?: WorkflowFailureCategory;
      }
  > {
    const signal = ctx.abortController.signal;
    if (signal.aborted) return { ok: false, error: "工作流已中断", aborted: true };
    const profiles = this.getProfilesFile();
    const profile = profiles.profiles[run.profileName] || profiles.profiles.default;
    const { template, candidates } = resolveStageCandidateChain(profile, stage, run.options.models);
    const st = run.stages[stage];

    if (candidates.length === 0) {
      st.status = "failed";
      this.persistRun(run);
      return {
        ok: false,
        error: `阶段 ${stage} 没有配置任何可用候选模型`,
        exhausted: true,
        failedStage: stage,
        triedCandidates: [],
      };
    }

    st.status = "running";
    st.queueReason = null;
    this.persistRun(run);

    // Explicit switch-model choices take precedence on new launches. A user-paused
    // stage can instead resume its recorded candidate in the same room.
    const orderedCandidates = [...candidates];
    const hasExplicitStageOverride = Boolean(run.options.models?.[stage]);
    const pausedAttempt = ctx.pausedStages?.delete(stage) ? st.attempts.at(-1) : undefined;
    if (st.activeSubRoomId && (!hasExplicitStageOverride || pausedAttempt)) {
      const existingRoom = this.deps.kernel.getRoom(st.activeSubRoomId);
      const assigned = existingRoom?.workflowMeta?.assignedModel;
      const resumesAssigned =
        pausedAttempt && assigned &&
        pausedAttempt.subRoomId === st.activeSubRoomId &&
        pausedAttempt.mode === assigned.mode &&
        pausedAttempt.model === assigned.model &&
        pausedAttempt.effort === assigned.effort;
      if (assigned && (!hasExplicitStageOverride || resumesAssigned)) {
        const idx = orderedCandidates.findIndex(
          (c) => c.mode === assigned.mode && c.model === assigned.model &&
            (!resumesAssigned || c.effort === assigned.effort),
        );
        if (idx > 0) {
          const [chosen] = orderedCandidates.splice(idx, 1);
          orderedCandidates.unshift(chosen);
        }
      }
    }

    let lastError = "未知错误";
    let lastFailureCategory: WorkflowFailureCategory | undefined;
    let switchedCandidate = false;
    const triedCandidates: WorkflowModelCandidate[] = [];

    for (let cIdx = 0; cIdx < orderedCandidates.length; cIdx += 1) {
      if (ctx.abortController.signal.aborted) {
        return { ok: false, error: "已手动停止", aborted: true };
      }

      const candidate = orderedCandidates[cIdx];
      triedCandidates.push(candidate);
      const maxSameTries = Math.max(0, template.sameModelRetries || 0) + 1;

      for (let sameTry = 0; sameTry < maxSameTries; sameTry += 1) {
        if (ctx.abortController.signal.aborted) {
          return { ok: false, error: "已手动停止", aborted: true };
        }

        const hadActiveSubRoom = Boolean(st.activeSubRoomId);
        const existingRoom = st.activeSubRoomId ? this.deps.kernel.getRoom(st.activeSubRoomId) : undefined;
        const modelChangedFromExisting = Boolean(
          existingRoom?.workflowMeta?.assignedModel &&
            (existingRoom.workflowMeta.assignedModel.mode !== candidate.mode ||
              existingRoom.workflowMeta.assignedModel.model !== candidate.model),
        );
        const isReplacement = (switchedCandidate || modelChangedFromExisting) && sameTry === 0;
        const nextAttemptNum =
          isReplacement || !hadActiveSubRoom
            ? st.attempts.length + 1
            : Math.max(1, st.attempts[st.attempts.length - 1]?.attempt || 1);

        const subRoom = this.ensureOrAlignStageSubRoom(
          run,
          stage,
          candidate,
          nextAttemptNum,
          isReplacement,
        );
        const cwd = this.resolveStageCwd(run, stage);
        const attemptRecord: WorkflowStageAttempt = {
          attempt: nextAttemptNum,
          subRoomId: subRoom.id,
          mode: candidate.mode,
          model: candidate.model,
          ...(candidate.effort ? { effort: candidate.effort } : {}),
          outcome: "running",
          error: null,
          startedAt: new Date().toISOString(),
          completedAt: null,
        };
        st.attempts.push(attemptRecord);
        this.persistRun(run);

        let effectivePrompt = prompt;
        if (isReplacement) {
          const prevExcerpt = st.latestOutputExcerpt || "（原阶段尚无有效文本输出）";
          const latestReview = run.reviews[run.reviews.length - 1];
          const failureHint = lastFailureCategory
            ? `上一候选失败分类：${formatFailureCategoryLabel(lastFailureCategory)}（${lastError}）`
            : lastError && lastError !== "未知错误"
              ? `上一候选失败原因：${lastError}`
              : "";
          effectivePrompt = [
            `【接替子房上下文交接（第 ${nextAttemptNum} 次尝试）】`,
            `上一候选模型未能完成本阶段，你已接替继续，工作区保持在：${cwd}`,
            failureHint,
            `上一尝试摘要：${prevExcerpt}`,
            latestReview
              ? `最新审阅摘要（第 ${latestReview.round} 轮）：${latestReview.summary}`
              : "",
            `---`,
            prompt,
          ]
            .filter(Boolean)
            .join("\n\n");
        }
        let releaseSlot: (() => void) | null = null;
        try {
          releaseSlot = await this.concurrencyGate.acquire(candidate, {
            signal: ctx.abortController.signal,
            onQueued: (info) => {
              st.queueReason = info.reason;
              this.persistRun(run);
              this.emit({
                type: "workflow_stage_live",
                runId: run.runId,
                projectRoomId: run.projectRoomId,
                stage,
                subRoomId: subRoom.id,
                status: "running",
                activeStepTitle: info.reason,
                startedAt: Date.now(),
              });
            },
          });
        } catch (err) {
          if (attemptRecord.outcome === "running") {
            attemptRecord.outcome = "aborted";
            attemptRecord.error = err instanceof Error ? err.message : String(err);
            attemptRecord.completedAt = new Date().toISOString();
            st.queueReason = null;
            this.persistRun(run);
          }
          return { ok: false, error: "已手动停止", aborted: true };
        }

        if (st.queueReason) {
          st.queueReason = null;
          this.persistRun(run);
        }

        const liveStartedAt = Date.now();
        this.emit({
          type: "workflow_stage_live",
          runId: run.runId,
          projectRoomId: run.projectRoomId,
          stage,
          subRoomId: subRoom.id,
          status: "running",
          activeStepTitle: `${STAGE_LABEL_ZH[stage]}执行中（${candidate.mode}/${candidate.model}）`,
          startedAt: liveStartedAt,
        });

        let turnRes: WorkflowTurnExecutionResult;
        let skipRemainingSameModelRetries = false;
        let attemptFailureCategory: WorkflowFailureCategory | undefined;
        try {
          signal.throwIfAborted();
          const skillBlock = renderStageSkillBlock(stage, run.resolvedSkills?.[stage]);
          if (skillBlock) {
            // A room can exist before dispatch, and cancellation can roll back its first user message.
            const room = this.deps.kernel.getRoom(subRoom.id);
            const hasSkillInstructions = room?.segments.some(({ segmentId, messageCount }) =>
              messageCount > 0 && this.deps.kernel.getSegmentMessages(subRoom.id, segmentId).messages.some(
                (message) => message.role === "user" && message.content.includes(skillBlock),
              ),
            );
            if (!hasSkillInstructions) {
              effectivePrompt = injectStageSkillBlock(effectivePrompt, skillBlock);
            }
          }
          turnRes = await this.runEngineTurn({
            runId: run.runId,
            stage,
            subRoomId: subRoom.id,
            prompt: effectivePrompt,
            cwd,
            candidate,
            authPreset: subRoom.authState?.preset ?? "readonly",
            signal: ctx.abortController.signal,
            onLive: (patch) => {
              if (signal.aborted) return;
              this.emit({
                type: "workflow_stage_live",
                runId: run.runId,
                projectRoomId: run.projectRoomId,
                stage,
                subRoomId: subRoom.id,
                status: patch.status,
                liveText: patch.liveText,
                activeStepTitle: patch.activeStepTitle,
                startedAt: liveStartedAt,
              });
            },
          });

          // Only a workflow-level cancel aborts the entire pipeline; a single-turn abort
          // falls through to candidate failover.
          signal.throwIfAborted();

          const diagnosis = classifyWorkflowTurnFailure({
            ok: turnRes.ok,
            text: turnRes.text,
            error: turnRes.error,
            aborted: turnRes.aborted,
            workflowAborted: false,
            hasStructuredToolSubmission:
              stage === "review" && this.pendingSubmittedReviews.has(subRoom.id),
          });

          const recordSuccess = (output: string) => {
            if (stage === "research") {
              const version = (st.contractVersion ?? 0) + 1;
              writeContractArtifact(path.join(this.runDirectory(run), `contract-v${version}.md`), output);
              st.contractVersion = version;
              st.contractText = output;
            }
            attemptRecord.outcome = "ok";
            attemptRecord.completedAt = new Date().toISOString();
            st.status = "done";
            st.latestOutputExcerpt = excerptText(output);
            options?.onSuccess?.();
            this.persistRun(run);
          };
          if (diagnosis.failed) {
            attemptFailureCategory = diagnosis.category;
            skipRemainingSameModelRetries = diagnosis.skipSameModelRetries;
            turnRes = {
              ok: false,
              text: turnRes.text,
              error: diagnosis.reason || turnRes.error || "阶段执行失败",
            };
          } else if (options?.validateResult) {
            let check = await options.validateResult(subRoom.id, turnRes.text);
            signal.throwIfAborted();
            if (!check.ok && check.correctionPrompt) {
              // At most 1 format-correction continuation in the SAME review sub-room; NEVER downgrade to PASS.
              const retryRes = await this.runEngineTurn({
                runId: run.runId,
                stage,
                subRoomId: subRoom.id,
                prompt: check.correctionPrompt,
                cwd,
                candidate,
                authPreset: subRoom.authState?.preset ?? "readonly",
                signal: ctx.abortController.signal,
              });
              signal.throwIfAborted();
              const retryDiagnosis = classifyWorkflowTurnFailure({
                ok: retryRes.ok,
                text: retryRes.text,
                error: retryRes.error,
                aborted: retryRes.aborted,
                workflowAborted: false,
                hasStructuredToolSubmission:
                  stage === "review" && this.pendingSubmittedReviews.has(subRoom.id),
              });
              if (!retryDiagnosis.failed) {
                turnRes = retryRes;
                check = await options.validateResult(subRoom.id, retryRes.text);
                signal.throwIfAborted();
              } else {
                attemptFailureCategory = retryDiagnosis.category;
                skipRemainingSameModelRetries = retryDiagnosis.skipSameModelRetries;
                check = { ok: false, error: retryDiagnosis.reason || retryRes.error || check.error };
              }
            }
            if (!check.ok) {
              attemptFailureCategory = attemptFailureCategory || "validation_failed";
              turnRes = { ok: false, text: turnRes.text, error: check.error };
            } else {
              recordSuccess(turnRes.text);
              return { ok: true, subRoomId: subRoom.id, text: turnRes.text, validated: check.value };
            }
          } else {
            recordSuccess(turnRes.text);
            return { ok: true, subRoomId: subRoom.id, text: turnRes.text };
          }
        } catch (err) {
          if (!signal.aborted) throw err;
          if (attemptRecord.outcome === "running") {
            attemptRecord.outcome = "aborted";
            attemptRecord.error = err instanceof Error ? err.message : String(err);
            attemptRecord.completedAt = new Date().toISOString();
            this.persistRun(run);
          }
          return { ok: false, error: "工作流已中断", aborted: true };
        } finally {
          releaseSlot();
        }

        lastError = turnRes.error || "阶段执行失败";
        lastFailureCategory = attemptFailureCategory;
        const hasMoreCandidates = cIdx < orderedCandidates.length - 1;
        const hasMoreSameRetries = !skipRemainingSameModelRetries && sameTry < maxSameTries - 1;
        attemptRecord.outcome = !hasMoreSameRetries && hasMoreCandidates ? "superseded" : "failed";
        if (attemptFailureCategory) {
          attemptRecord.failureCategory = attemptFailureCategory;
        }
        attemptRecord.error = lastError;
        attemptRecord.completedAt = new Date().toISOString();
        if (turnRes.text) {
          st.latestOutputExcerpt = excerptText(turnRes.text);
        }
        this.persistRun(run);

        if (skipRemainingSameModelRetries) {
          break;
        }
      }

      switchedCandidate = true;
    }

    st.status = "failed";
    this.persistRun(run);
    return {
      ok: false,
      error: `阶段「${STAGE_LABEL_ZH[stage]}」候选模型链已全部耗尽：${lastError}`,
      exhausted: true,
      failedStage: stage,
      triedCandidates,
      lastFailureCategory,
    };
  }

  private interventionReport(run: WorkflowRunState, detail?: string): string {
    const blockers = persistentCoreBlockers(run.reviews);
    const latest = run.reviews.at(-1);
    return [
      "项目 Bot 根因诊断报告",
      detail,
      latest ? formatReviewHumanSummary(latest) : "独立审阅证据待补齐。",
      blockers.length ? `持续阻断：${blockers.map((item) =>
        `${item.owner}/${item.location}（${item.consecutiveRounds} 轮）`).join("、")}` : "",
      ...(run.botInterventions ?? []).map((record) => [
        `第 ${record.round} 轮 · ${record.triggers.join("、")} · ${record.choice ?? "待作答"}`,
        record.diagnosis ?? "根因或测试证据待验证。",
        record.changedFiles ? `工作树改动：${JSON.stringify(record.changedFiles)}` : "",
        record.verification?.checks.length ? `定向测试回执：${JSON.stringify(record.verification.checks)}` : "",
        record.reviewResult ? `复审：${record.reviewResult.verdict}，${record.reviewResult.blockingCount} 项阻断。\n${record.reviewResult.summary}` : "",
      ].filter(Boolean).join("\n")),
    ].filter(Boolean).join("\n\n");
  }

  private async quiesceInterventionWriters(run: WorkflowRunState): Promise<boolean> {
    const launches = this.pendingLongTaskLaunches.get(run.runId);
    for (const controller of launches?.keys() ?? []) controller.abort();
    await Promise.allSettled([...(launches?.values() ?? [])].map(({ promise }) => promise));
    if (run.longTasks?.some((task) => task.status === "running")) {
      const result = await (this.deps.cleanupLongTasks ?? cleanupOwnedLongTasks)(run.longTasks);
      run.longTasks = result.tasks;
      this.persistRun(run);
    }
    return !run.longTasks?.some((task) => task.status === "running");
  }

  private openBotIntervention(
    run: WorkflowRunState,
    triggers: WorkflowBotInterventionTrigger[],
    reason: string,
    humanOnly: boolean,
    authority?: WorkflowGateAuthority,
    evolution?: WorkflowGateState["evolution"],
    openedWorkspaceFingerprint?: string,
  ): void {
    const gateId = `gate-intervention-r${run.currentRound}-${crypto.randomBytes(4).toString("hex")}`;
    const latest = run.reviews.at(-1);
    const readOnlyReview = !humanOnly && (triggers.includes("manual_pause") ||
      !this.hasCurrentReviewOf(run, openedWorkspaceFingerprint));
    const allowedChoices = BOT_INTERVENTION_CHOICES.filter((choice) =>
      !(humanOnly && (choice === "escalate" || choice === "summarize")) &&
      !(choice === "instruct-backend" && run.options.skipBackend) &&
      !(choice === "instruct-frontend" && run.options.skipFrontend) &&
      !(choice === "re-review" && !readOnlyReview && !this.hasActiveInterventionWorktree(run)));
    const openedAt = new Date().toISOString();
    (run.botInterventions ??= []).push({
      gateId, round: run.currentRound, triggers, openedAt, ...(humanOnly ? { escalatedToHuman: true } : {}),
    });
    const rootCauseReport = humanOnly ? this.interventionReport(run, reason) : undefined;
    if (rootCauseReport) run.rootCauseReport = rootCauseReport;
    this.openGate(run, {
      gateId, gateKind: "bot_intervention", round: run.currentRound, reason, humanOnly,
      allowedChoices, recommendedChoice: humanOnly ? "stop" : "fix-all", openedAt,
      blockingCount: latest?.blockingCount ?? 0, noteCount: latest?.noteCount ?? 0,
      summary: latest ? formatReviewHumanSummary(latest) : reason,
      interventionTriggers: triggers, rootCauseReport, evolution,
      ...(openedWorkspaceFingerprint ? { openedWorkspaceFingerprint } : {}),
      authority: {
        ...authority, gateKind: "bot_intervention", gateMode: run.options.gateMode,
        authority: humanOnly ? "human" : "project-bot", mustEscalateToHuman: humanOnly,
        allowedBotChoices: humanOnly ? [] : (authority?.allowedBotChoices ?? allowedChoices).filter((choice) => allowedChoices.includes(choice)),
        escalationReasons: authority?.escalationReasons ?? [],
        recommendedAction: humanOnly ? "human-review" : "diagnose", recommendedReason: reason,
      },
    });
  }

  private hasActiveInterventionWorktree(run: WorkflowRunState): boolean {
    return run.options.useWorktree && Object.values(run.worktrees).some((tree) => tree?.status === "active");
  }

  private deniedPaths(): string[] {
    return [...(this.deps.engine?.authManager.getPolicy().deniedPaths ?? [])];
  }

  private hasCustomReadRestrictions(denied: readonly string[]): boolean {
    return denied.some((rule) => !(DEFAULT_DENIED_PATHS as readonly string[]).includes(rule));
  }

  private assertUnchangedReadPolicy(denied: readonly string[]): void {
    if (JSON.stringify(this.deniedPaths()) !== JSON.stringify(denied)) {
      throw new Error("工作流读取策略已变更，请重试。");
    }
  }

  private allowedWorkflowPaths(run: WorkflowRunState, denied: readonly string[]) {
    return workflowPathAllowed([run.projectRoot, ...Object.values(run.worktrees).flatMap((tree) =>
      tree?.status === "active" ? [tree.path] : [])], denied);
  }

  private openGate(run: WorkflowRunState, gate: WorkflowGateState): void {
    // Release the current loop's execution lock before notifying subscribers or waking the bot,
    // so an immediate `answerGate` call never races with the exiting `runPipeline` `.finally()`.
    const curCtx = this.execContexts.get(run.runId);
    if (curCtx) {
      curCtx.running = false;
      this.execContexts.delete(run.runId);
    }
    this.applyBotGatePolicy(run, gate);
    if (gate.humanOnly && !gate.rootCauseReport && run.botInterventions?.length) {
      gate.rootCauseReport = run.rootCauseReport = this.interventionReport(run, gate.reason);
    }
    run.status = "waiting_gate";
    run.activeGate = gate;
    this.persistRun(run);
    this.emit({
      type: "workflow_gate_opened",
      revision: this.globalRevision,
      runId: run.runId,
      projectRoomId: run.projectRoomId,
      gate: structuredClone(gate),
    });

    const ownerText = gate.humanOnly
      ? "当前关口仅允许主人拍板，请在右侧「工作流」面板选择后续动作。"
      : "当前为 bot-auto 关口，已通知项目 bot 自主判断，主人也可随时在右侧「工作流」面板接管。";
    if (!this.quietGateWake(run, gate)) this.postMotherRoomNotice(
      run,
      `工作流 ${formatWorkflowDisplayLabel(run)} 在第 ${gate.round} 轮打开关口（${gate.gateId}）。\n\n依据：${gate.reason}\n${gate.rootCauseReport ?? gate.summary}\n\n下一步：${ownerText}`,
      "gate_opened",
    );

    this.enqueueGateWake(run, gate);
  }

  private convergenceFuseReason(run: WorkflowRunState): WorkflowGateAuthority["convergenceFuseReason"] {
    if (run.options.gateMode !== "bot-auto") return undefined;
    if (run.currentRound >= (run.options.maxTotalRepairRounds ?? DEFAULT_MAX_TOTAL_REPAIR_ROUNDS)) {
      return "max_total_repair_rounds";
    }
    if ((run.operationalCounters?.consecutiveStagnantBotInterventions ?? 0) >=
        (run.options.maxConsecutiveStagnantBotInterventions ?? DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS)) {
      return "max_consecutive_stagnant_bot_interventions";
    }
    return undefined;
  }

  private applyBotGatePolicy(run: WorkflowRunState, gate: WorkflowGateState, workspaceChanged = false): void {
    const authority = gate.authority;
    if (run.options.gateMode !== "bot-auto" || gate.humanOnly || authority?.authority !== "project-bot") return;
    const reviewGate = gate.gateKind === "review" || gate.gateKind === "bot_intervention" || gate.gateKind === "host_verification";
    if (gate.gateKind === "review" && !gate.allowedChoices.includes("re-review")) gate.allowedChoices.push("re-review");
    if (!gate.allowedChoices.includes("escalate")) gate.allowedChoices.push("escalate");
    if (reviewGate) {
      authority.allowedBotChoices = authority.allowedBotChoices.filter((choice) =>
        !(choice === "instruct-backend" && run.options.skipBackend) &&
        !(choice === "instruct-frontend" && run.options.skipFrontend));
      const reviewed = !workspaceChanged && this.hasReviewedGateWorkspace(run, gate);
      const reason = this.convergenceFuseReason(run) ?? authority.convergenceFuseReason;
      if (reason) {
        const canSummarize = reviewed && (!authority.convergenceFuseTriggered || authority.allowedBotChoices.includes("summarize"));
        authority.convergenceFuseTriggered = true;
        authority.convergenceFuseReason = reason;
        authority.fuseSoftRetries ??= 0;
        authority.allowedBotChoices = BOT_CLOSE_CHOICES.filter((choice) => canSummarize || choice !== "summarize");
        authority.recommendedAction = "force-close-review";
        authority.recommendedReason = canSummarize
          ? "防烧光保险丝已触发，请核对审阅证据后总结、停止或主动升级。"
          : "防烧光保险丝已触发，当前工作区缺少匹配的独立审阅，请停止或主动升级。";
        gate.reason = authority.recommendedReason;
      } else if (!reviewed) {
        authority.allowedBotChoices = authority.allowedBotChoices.filter((choice) => choice !== "summarize");
        const hostBudgetExhausted = gate.gateKind === "host_verification" && authority.botAutoHostReReviewsRemaining === 0;
        const knownDrift = workspaceChanged || Boolean(gate.openedWorkspaceFingerprint && run.reviews.at(-1)?.workspaceFingerprint);
        // Changed code needs a fresh review even when repeat host verification is capped.
        if ((!hostBudgetExhausted || knownDrift) && !authority.allowedBotChoices.includes("re-review")) {
          authority.allowedBotChoices.unshift("re-review");
        }
        if (authority.allowedBotChoices.includes("re-review")) {
          if (!gate.allowedChoices.includes("re-review")) gate.allowedChoices.push("re-review");
          gate.recommendedChoice = "re-review";
          authority.recommendedAction = "re-review";
          authority.recommendedReason = "工作区缺少匹配的独立审阅，请复审当前内容后再决定是否总结。";
        }
      }
    }
    if (!authority.allowedBotChoices.includes(gate.recommendedChoice) || authority.convergenceFuseTriggered) {
      gate.recommendedChoice = authority.allowedBotChoices[0] ?? "stop";
    }
  }

  private restoreBotGatePolicy(run: WorkflowRunState): void {
    const gate = run.activeGate;
    if (run.status !== "waiting_gate" || run.options.gateMode !== "bot-auto" || !gate?.authority ||
        this.pendingInterventionVerification(run)) return;
    const oldAuthority = gate.authority;
    const wasHumanOnly = gate.humanOnly || oldAuthority.mustEscalateToHuman || oldAuthority.authority === "human";
    const oldPolicyReasons = new Set([
      "quota_exhausted", "consecutive_regressions", "bot_auto_limit_exhausted", "stagnant_core_blockers",
      "bot_auto_host_re_review_limit_exhausted", "bot_auto_handoff_limit_exhausted",
      "bot_auto_longtask_continue_limit_exhausted",
    ]);
    if (wasHumanOnly) {
      if (gate.interventionTriggers?.includes("security_overreach") ||
          !oldAuthority.escalationReasons.length ||
          !oldAuthority.escalationReasons.every((reason) => oldPolicyReasons.has(reason))) return;
      if (gate.gateKind === "bot_intervention") {
        // Legacy automatic interventions reused quota escalation metadata when writer cleanup failed.
        const quotaOnlyReason = "项目 Bot 干预额度已用尽，仍有核心阻断。";
        if (gate.reason !== quotaOnlyReason || oldAuthority.recommendedReason !== quotaOnlyReason ||
            run.longTasks?.some((task) => task.status === "running" || task.pendingUnitDescription ||
              (task.cleanupRequestedAt && !task.completedAt))) return;
      }
    }
    let authority: WorkflowGateAuthority;
    if (gate.gateKind === "host_verification") {
      authority = this.hostVerificationAuthority(run);
    } else if (gate.gateKind === "handoff" && (oldAuthority.escalationReasons.length === 0 ||
        oldAuthority.escalationReasons.includes("bot_auto_handoff_limit_exhausted"))) {
      authority = evaluateHandoffGateAuthority({
        gateMode: "bot-auto", pending: ["termination"], workspaceConflicts: [],
        botAutoHandoffRetriesUsed: oldAuthority.botAutoHandoffRetriesUsed ?? 0,
        maxBotAutoHandoffRetries: oldAuthority.maxBotAutoHandoffRetries ?? DEFAULT_MAX_BOT_AUTO_HANDOFF_RETRIES,
      });
    } else if (gate.gateKind === "longtask-limit" && (oldAuthority.escalationReasons.length === 0 ||
        oldAuthority.escalationReasons.includes("bot_auto_longtask_continue_limit_exhausted"))) {
      authority = evaluateLongTaskLimitAuthority({
        gateMode: "bot-auto", healthy: oldAuthority.allowedBotChoices.includes("continue") || gate.humanOnly,
        botAutoLongTaskContinuesUsed: oldAuthority.botAutoLongTaskContinuesUsed ?? 0,
        maxBotAutoLongTaskContinues: oldAuthority.maxBotAutoLongTaskContinues ?? DEFAULT_MAX_BOT_AUTO_LONG_TASK_CONTINUES,
      });
    } else if (gate.gateKind === "review" || gate.gateKind === "bot_intervention") {
      const evolution = gate.evolution ?? analyzeRoundEvolution(run.reviews);
      authority = evaluateReviewGateAuthority({
        gateMode: "bot-auto", needsFix: gate.blockingCount > 0, evolution,
        botAutoGateRoundsUsed: run.extraBotAutoRepairsUsed ?? 0,
        maxBotAutoGateRounds: run.options.maxBotAutoGateRounds ?? DEFAULT_MAX_BOT_AUTO_GATE_ROUNDS,
      });
      if (gate.gateKind === "bot_intervention") {
        if (gate.interventionTriggers?.includes("manual_pause")) {
          if (!authority.allowedBotChoices.includes("re-review")) authority.allowedBotChoices.push("re-review");
        } else if (!this.hasActiveInterventionWorktree(run)) {
          authority.allowedBotChoices = authority.allowedBotChoices.filter((choice) => choice !== "re-review");
        }
      }
    } else {
      return;
    }
    const updated = structuredClone(gate);
    updated.authority = wasHumanOnly
      ? { ...oldAuthority, ...authority, gateKind: gate.gateKind }
      : { ...oldAuthority, allowedBotChoices: oldAuthority.convergenceFuseTriggered
        ? oldAuthority.allowedBotChoices : authority.allowedBotChoices };
    updated.humanOnly = authority.mustEscalateToHuman;
    if (!updated.humanOnly && authority.allowedBotChoices.includes("summarize") && !updated.allowedChoices.includes("summarize")) {
      updated.allowedChoices.push("summarize");
    }
    if (gate.gateKind === "bot_intervention" && gate.interventionTriggers?.includes("manual_pause") &&
        !updated.allowedChoices.includes("re-review")) updated.allowedChoices.push("re-review");
    this.applyBotGatePolicy(run, updated);
    if (JSON.stringify(updated) === JSON.stringify(gate)) return;
    run.activeGate = updated;
    this.persistRun(run);
  }

  private quietGateWake(run: WorkflowRunState, gate: WorkflowGateState): boolean {
    return !gate.humanOnly && (run.options.notificationMode ?? "quiet") === "quiet" &&
      (gate.authority?.convergenceFuseTriggered || gate.gateKind === "bot_intervention" || Boolean(run.botInterventions?.length &&
        gate.gateKind === "review" && gate.recommendedChoice === "summarize"));
  }

  recoverGateWakes(): void {
    for (const run of this.runs.values()) {
      if (run.status === "waiting_gate" && run.activeGate) this.enqueueGateWake(run, run.activeGate);
    }
  }

  private enqueueGateWake(run: WorkflowRunState, gate: WorkflowGateState): void {
    if (!gate.humanOnly && !this.pendingInterventionVerification(run) && this.deps.wakeProjectBotForGate) {
      const wakeFn = this.deps.wakeProjectBotForGate;
      const quiet = this.quietGateWake(run, gate);
      const isolated = quiet || gate.gateKind === "bot_intervention";
      const wakePayload = {
        projectRoomId: run.projectRoomId,
        runId: run.runId,
        gate: structuredClone(gate),
        quiet,
        prompt: [
          `[工作流关口唤醒] ${formatWorkflowDisplayLabel(run)} gateId=${gate.gateId} round=${gate.round}`,
          ...(this.hasCustomReadRestrictions(this.deniedPaths()) ? [] : [`原因：${gate.reason}`, `审阅摘要：${gate.summary}`]),
          `推荐动作：${gate.recommendedChoice}；项目 bot 可选动作：${(gate.authority?.allowedBotChoices ?? gate.allowedChoices).join(", ")}`,
          `累计轮次：${run.currentRound}/${run.options.maxTotalRepairRounds ?? DEFAULT_MAX_TOTAL_REPAIR_ROUNDS}；连续无进展：${run.operationalCounters?.consecutiveStagnantBotInterventions ?? 0}/${run.options.maxConsecutiveStagnantBotInterventions ?? DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS}。`,
          "你可以自主处理中间关口。请核对历轮证据，避免原样重派已经失败的返修。",
          "summarize 需要至少 20 字审查结论与遗留风险说明。独立审阅、打开关口和提交签署时的工作区内容必须一致。改代码必须独立复审，禁止 Git 提交、合并和推送。",
          ...(gate.authority?.convergenceFuseTriggered ? ["防烧光保险丝已触发，不得继续返修或复审；按允许动作收口。"] : []),
          ...(gate.gateKind === "bot_intervention" ? [
            `诊断账本：${this.store.getRunFilePath(run.projectSlug, run.runId)}`,
            "受控修复须记录根因、实际改动和定向测试回执，再进入独立复审。只允许在本轮隔离工作树内修复，严禁提交、合并、推送或跳过复审。",
          ] : []),
          ...(gate.gateKind === "host_verification" && gate.authority?.allowedBotChoices.includes("re-review")
            ? [this.hasReviewedGateWorkspace(run, gate)
              ? "请先在宿主机补齐实际验证证据，再选择 re-review，并在 reason 提供回执路径和摘要。证据未齐时保持等待。"
              : "请说明工作区版本问题并选择 re-review。环境验证仍需实际回执。"]
            : []),
          isolated ? "根据预载诊断证据输出 JSON 决策。" :
            `请调用 tedcub_workflow(action="answer_gate", runId="${run.runId}", gateId="${gate.gateId}", choice=..., reason=...) 做出决策。`,
        ].join("\n"),
      };
      queueMicrotask(() => wakeFn(wakePayload));
    }
  }

  private hostCapabilityHint(run: WorkflowRunState): string {
    if (run.currentRound !== 0 || run.options.hostAccess === true) return "";
    const requirements = `${run.task}\n${run.constraints ?? ""}`;
    const hostResource = /\bGPU\b|\/dev\/nvidia|nvidia-smi|systemd\s+--user|独占(?:的)?(?:服务|模型)|\b18300\b/i;
    const localPort = /(?:本地|本机|宿主机|回环)(?:上|地址|服务|监听)?的?[ \t]*(?:(?:tcp|udp)[ \t]*)?端口|\b(?:local|host|loopback|localhost)[ \t]+(?:(?:tcp|udp)[ \t]+)?ports?\b/i;
    const loopbackAddress = /(?<![\w.:-])(?:localhost|127\.0\.0\.1|\[::1\])[ \t]*[:：][ \t]*\d{1,5}\b/i;
    return [hostResource, localPort, loopbackAddress].some((pattern) => pattern.test(requirements))
      ? "【隔离能力提示】本次子房在隔离环境内运行。遇到不可达的硬件、本机端口或独占服务，请保留不可达证据，将实机验收交由宿主机项目 bot 完成。避免反复探测，禁止自行提升权限。"
      : "";
  }

  private buildResearchPrompt(run: WorkflowRunState, contractRevisionNote?: string): string {
    if (contractRevisionNote) {
      return [
        `【接口契约修订（v${(run.stages.research.contractVersion ?? 0) + 1}）】`,
        `任务：${run.task}`,
        formatResearchContract(run.stages.research),
        `审阅或关口提出的契约问题：`,
        contractRevisionNote,
        `请只读核查代码库后，输出修订后的完整前后端接口契约与明确变更点（严禁修改文件）。`,
      ].join("\n\n");
    }
    return [
      `【工作流前期调研（只读）】`,
      `项目目录：${run.projectRoot}`,
      run.proposalId ? `关联提案：${run.proposalTitle || resolveWorkflowProposal(run.proposalId).proposalTitle || run.proposalId}` : "",
      `任务目标：${run.task}`,
      run.constraints ? `附加约束：${run.constraints}` : "",
      this.hostCapabilityHint(run),
      `请摸排现有代码结构并输出清晰的前后端接口契约、改动文件清单与验证命令（只读，不要修改任何代码）。`,
      longTaskBriefHint(run.runId, "research"),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private runDirectory(run: WorkflowRunState): string {
    return path.dirname(this.store.getRunFilePath(run.projectSlug, run.runId));
  }

  private researchContractPrompt(run: WorkflowRunState): string {
    const version = run.stages.research.contractVersion;
    const file = version ? path.join(this.runDirectory(run), `contract-v${version}.md`) : undefined;
    return [
      formatResearchContract(run.stages.research),
      file && fs.existsSync(file) ? `接口契约文件：${file}` : "",
    ].filter(Boolean).join("\n");
  }

  private buildDevPrompt(
    run: WorkflowRunState,
    role: "backend" | "frontend",
    repairContext?: { review?: WorkflowReviewRecord; instruction?: string; includeNotes?: boolean },
  ): string {
    const cwd = this.resolveStageCwd(run, role);
    const researchText = this.researchContractPrompt(run);
    const sharedContractRule = `共享契约目录（${(run.options.sharedContractPaths ?? DEFAULT_SHARED_CONTRACT_PATHS).join("、")}）仅允许后端修改。前端按后端快照对齐，不自行修改共享契约。`;
    const strictMockRule = role === "frontend"
      ? "API Mock 必须严格校验路径、请求方法和 query/body 键名，拒绝未知键和缺失必填键。分别断言合法 cursor 和错误 offset 等请求，禁止静默吞参。"
      : "";
    if (repairContext) {
      const findingsBlock = repairContext.review
        ? formatReviewFindingsForRepair(
            repairContext.review,
            repairContext.includeNotes ? "all" : role,
            Boolean(repairContext.includeNotes),
          )
        : "";
      return [
        `【第 ${run.currentRound} 轮返修 · ${STAGE_LABEL_ZH[role]}】`,
        `你的隔离工作区路径：${cwd}（只允许修改此目录，严禁 git commit / merge / push）`,
        researchText,
        sharedContractRule,
        strictMockRule,
        findingsBlock ? `需要修复的审阅问题：\n${findingsBlock}` : "",
        repairContext.instruction ? `定向指示：\n${repairContext.instruction}` : "",
        `请在原工作区完成最小修复并复跑对应测试/构建，汇报修改文件与真实测试输出。`,
        longTaskBriefHint(run.runId, role),
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    return [
      `【工作流开发阶段 · ${STAGE_LABEL_ZH[role]}】`,
      `你的隔离工作区路径：${cwd}（只允许修改此目录，严禁改动主工作区或执行 git commit / merge / push）`,
      `任务目标：${run.task}`,
      run.constraints ? `附加约束：${run.constraints}` : "",
      researchText,
      sharedContractRule,
      strictMockRule,
      role === "backend" ? this.hostCapabilityHint(run) : "",
      `请完成本端实现与针对性测试，汇报改动文件与真实测试结果。`,
      longTaskBriefHint(run.runId, role),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private async buildReviewPrompt(run: WorkflowRunState): Promise<string> {
    const denied = this.deniedPaths();
    const allowed = this.allowedWorkflowPaths(run, denied);
    const parts: string[] = [
      `【独立代码审阅 · 第 ${run.currentRound} 轮（只读）】`,
      `任务目标：${run.task}`,
      this.researchContractPrompt(run),
    ];

    const hostEvidence = [...run.gateDecisions].reverse().find((decision) =>
      decision.gateKind === "host_verification" &&
      decision.choice === "re-review" &&
      decision.round === run.currentRound - 1,
    )?.reason;
    const intervention = this.acceptedInterventionForReview(run);
    if (intervention && intervention.choice === "re-review") {
      const changed = intervention.changedFiles;
      const safeReceipt = changed && [...changed.backend, ...changed.frontend].every(allowed);
      if (safeReceipt) parts.push(`直接复审说明（独立核对）：\n${intervention.reason}\n实际工作树改动：${JSON.stringify(changed)}\n执行验证：${JSON.stringify(intervention.verification?.checks ?? [])}`);
      if (!changed && !this.hasCustomReadRestrictions(denied)) {
        parts.push(`独立复审指示（只读核对当前工作树）：\n${intervention.reason}`);
      }
    }
    if (hostEvidence) {
      parts.push(`宿主机刚补齐的验证回执与说明（按审阅标准只读核对）：\n${hostEvidence}`);
    }

    if (run.worktrees.backend?.status === "active") {
      const digest = await buildWorktreeDiffDigest(run.worktrees.backend, 8000, allowed);
      parts.push(
        `后端 worktree：${run.worktrees.backend.path}（分支 ${run.worktrees.backend.branch}）\n改动文件：${digest.changedFiles.join(", ") || "（无改动）"}\nDiff 摘要：\n${digest.diffExcerpt || "（空）"}`,
      );
    } else if (!run.options.skipBackend) {
      parts.push(`后端汇报摘要：\n${run.stages.backend.latestOutputExcerpt || "（无）"}`);
    }

    if (run.worktrees.frontend?.status === "active") {
      const digest = await buildWorktreeDiffDigest(run.worktrees.frontend, 8000, allowed);
      parts.push(
        `前端 worktree：${run.worktrees.frontend.path}（分支 ${run.worktrees.frontend.branch}）\n改动文件：${digest.changedFiles.join(", ") || "（无改动）"}\nDiff 摘要：\n${digest.diffExcerpt || "（空）"}`,
      );
    } else if (!run.options.skipFrontend) {
      parts.push(`前端汇报摘要：\n${run.stages.frontend.latestOutputExcerpt || "（无）"}`);
    }

    if (run.options.hostAccess === true) {
      const targets = run.options.reviewLoopbackUrls;
      parts.push(targets?.length
        ? `通过 tedcub_workflow(action="probe_loopback") 可重复核验下列目标。省略 url 时批量核验，或传入一项目标的完整 URL。\n${targets.join("\n")}`
        : `当前工作流未配置回环目标。如需核验本机服务，请调用 tedcub_workflow(action="probe_loopback", url="http://127.0.0.1:端口/路径")，显式传入 url。仅支持非 Tedcub 控制面端口的 HTTP 回环地址。`);
    }

    parts.push(
      `请严格只读核查代码、契约与测试，完成后必须调用 \`tedcub_workflow_submit_review\` 提交结构化审阅结论（或若未挂载工具则在回复末段输出一个合法的 \`\`\`json:workflow-review 代码块）。字段要求：verdict ("PASS"|"PASS_WITH_NOTES"|"CHANGES_REQUESTED")、summary、contractCheck、findings[]（每项含 severity/owner/location/problem/suggestion/category/introducedInRound）、requiredChecks[]。`,
      `每项明确填写 category（core_blocker、regression、edge_case_nitpick 或 environment_blocker）和 introducedInRound（布尔值）。仅因宿主硬件、隔离权限或外部服务缺少验收证据时，使用 environment_blocker。代码或契约仍有缺陷时按对应代码分类另列。仅有证据表明是本轮新引入的问题才填 true，既有问题或证据仍未补齐填 false。`,
      longTaskBriefHint(run.runId, "review"),
    );

    this.assertUnchangedReadPolicy(denied);
    return parts.join("\n\n");
  }

  private async buildSummaryPrompt(run: WorkflowRunState): Promise<string> {
    const backendFiles =
      run.worktrees.backend?.status === "active"
        ? await listWorktreeChangedFiles(run.worktrees.backend.path, run.worktrees.backend.baseCommit)
        : [];
    const frontendFiles =
      run.worktrees.frontend?.status === "active"
        ? await listWorktreeChangedFiles(run.worktrees.frontend.path, run.worktrees.frontend.baseCommit)
        : [];
    const latestReview = run.reviews[run.reviews.length - 1];
    const skillsAudit = formatResolvedSkillsAudit(run.resolvedSkills);
    return [
      `【最终总结 · 提交前总审（只读，严禁 git commit / merge / push）】`,
      `runId：${run.runId} | 项目：${run.projectRoot}`,
      `任务目标：${run.task}`,
      run.worktrees.backend
        ? `后端 worktree：${run.worktrees.backend.path}（分支 ${run.worktrees.backend.branch}，改动文件：${backendFiles.join(", ") || "无"}）`
        : "",
      run.worktrees.frontend
        ? `前端 worktree：${run.worktrees.frontend.path}（分支 ${run.worktrees.frontend.branch}，改动文件：${frontendFiles.join(", ") || "无"}）`
        : "",
      `前后端重叠修改文件：${run.finalReview.overlappingFiles.length > 0 ? run.finalReview.overlappingFiles.join(", ") : "无重叠"}`,
      skillsAudit,
      latestReview ? `最新审阅结论：\n${formatReviewHumanSummary(latestReview)}` : "",
      `请用人话三段式输出提交前总审汇报：一句话结论；改动摘要、worktree 路径/分支、验证结果与重叠文件说明；建议的合并顺序（默认先后端后前端）及需要主人拍板的事项。如有值得沉淀的工程教训，可在文末附「### 复盘候选信号」列表（无则写「无」）。`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private async runPipeline(
    runId: string,
    entryPoint:
      | "research"
      | "dev"
      | "review"
      | "summary"
      | RepairEntryPoint,
    ctx: RunExecutionContext,
  ): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;

    const handlePipelineFailure = async (reason: string) => {
      if (run.options.gateMode === "bot-auto") {
        await this.beginStop(run, reason);
        return;
      }
      this.openGate(run, {
        gateId: `gate-err-r${run.currentRound}-${Date.now().toString(36).slice(-3)}`,
        gateKind: "error",
        round: run.currentRound,
        reason,
        humanOnly: true,
        recommendedChoice: "stop",
        allowedChoices: [
          "fix-all",
          "instruct-backend",
          "instruct-frontend",
          "instruct-contract",
          "summarize",
          "stop",
        ],
        summary: reason,
        blockingCount: 1,
        noteCount: 0,
        openedAt: new Date().toISOString(),
      });
    };

    const openSwitchGate = (
      failedStage: WorkflowStageId,
      failedEntryPoint: "research" | "dev" | "review" | "summary" | "repair",
      reason: string,
      triedCandidates: WorkflowModelCandidate[] = [],
    ) => {
      const authority = evaluateSwitchGateAuthority(run.options.gateMode);
      const switchCandidates = buildSwitchCandidateSuggestions(
        this.getProfilesFile(),
        failedStage,
        triedCandidates,
        this.deps.getEnabledModes?.(),
      );
      const gateId = `${failedStage}-switch-r${run.currentRound}-${Date.now().toString(36).slice(-3)}`;
      const candidateLines =
        switchCandidates.length > 0
          ? `\n可选接替模型：${switchCandidates.slice(0, 6).map((c) => `${c.mode}/${c.model}`).join("、")}`
          : "";
      this.openGate(run, {
        gateId,
        baseGateId: gateId,
        gateKind: "switch",
        reopenAttempt: 0,
        round: run.currentRound,
        reason,
        humanOnly: authority.mustEscalateToHuman,
        recommendedChoice: switchCandidates.length > 0 ? "switch-model" : "retry",
        allowedChoices: ["switch-model", "retry", "stop"],
        summary: `${reason}${candidateLines}\n\n请选择一个新模型接替继续（复用当前工作区与已有进度），或选择重试 / 停止。`,
        blockingCount: 1,
        noteCount: 0,
        openedAt: new Date().toISOString(),
        authority,
        failedStage,
        failedEntryPoint,
        switchCandidates,
      });
    };

    try {
      // Phase 1: Research
      if (entryPoint === "research") {
        run.currentStage = "research";
        this.persistRun(run);
        const res = await this.executeStageWithFailover(
          run,
          "research",
          this.buildResearchPrompt(run),
          ctx,
        );
        if (ctx.abortController.signal.aborted) return;
        if (!res.ok) {
          if (!res.aborted) {
            if (res.exhausted) {
              openSwitchGate("research", "research", res.error, res.triedCandidates);
            } else {
              await handlePipelineFailure(res.error);
            }
          }
          return;
        }
        this.postMotherRoomNotice(
          run,
          `工作流 ${formatWorkflowDisplayLabel(run)} 已完成前期调研（接口契约 v${run.stages.research.contractVersion}）。\n\n依据：${run.stages.research.latestOutputExcerpt || "已产出调研结论"}\n\n下一步：自动进入前后端开发阶段。`,
          "research_done",
        );
      }

      // Phase 2: Dev (parallel when useWorktree=true, serial backend->frontend when useWorktree=false)
      if (entryPoint === "research" || entryPoint === "dev") {
        run.currentStage = "dev";
        this.persistRun(run);
        type DevTaskResult = {
          role: "backend" | "frontend";
          ok: boolean;
          error?: string;
          aborted?: boolean;
          exhausted?: boolean;
          triedCandidates?: WorkflowModelCandidate[];
        };
        const devTasks: Array<() => Promise<DevTaskResult>> = [];
        if (!run.options.skipBackend && run.stages.backend.status !== "done") {
          devTasks.push(async () => {
            const r = await this.executeStageWithFailover(
              run,
              "backend",
              this.buildDevPrompt(run, "backend"),
              ctx,
            );
            return {
              role: "backend",
              ok: r.ok,
              error: r.ok ? undefined : r.error,
              aborted: !r.ok ? r.aborted : false,
              exhausted: !r.ok ? r.exhausted : false,
              triedCandidates: !r.ok ? r.triedCandidates : undefined,
            };
          });
        }
        if (!run.options.skipFrontend && run.stages.frontend.status !== "done") {
          devTasks.push(async () => {
            const r = await this.executeStageWithFailover(
              run,
              "frontend",
              this.buildDevPrompt(run, "frontend"),
              ctx,
            );
            return {
              role: "frontend",
              ok: r.ok,
              error: r.ok ? undefined : r.error,
              aborted: !r.ok ? r.aborted : false,
              exhausted: !r.ok ? r.exhausted : false,
              triedCandidates: !r.ok ? r.triedCandidates : undefined,
            };
          });
        }

        const results = run.options.useWorktree
          ? await Promise.all(devTasks.map((fn) => fn()))
          : await (async () => {
              const out: DevTaskResult[] = [];
              for (const fn of devTasks) {
                const one = await fn();
                out.push(one);
                if (!one.ok) break;
              }
              return out;
            })();

        if (ctx.abortController.signal.aborted) return;
        const failed = results.find((r) => !r.ok);
        if (failed) {
          if (!failed.aborted) {
            if (failed.exhausted) {
              openSwitchGate(
                failed.role,
                "dev",
                failed.error || `${failed.role} 开发阶段失败`,
                failed.triedCandidates,
              );
            } else {
              await handlePipelineFailure(failed.error || `${failed.role} 开发阶段失败`);
            }
          }
          return;
        }
        if (results.length > 0) {
          this.postMotherRoomNotice(
            run,
            `工作流 ${formatWorkflowDisplayLabel(run)} 已完成开发阶段（${run.options.useWorktree ? "独立 worktree 并行" : "工作区串行"}）。\n\n依据：${results.map((r) => `${STAGE_LABEL_ZH[r.role]}已完成`).join("、")}。\n\n下一步：自动进入第 ${run.currentRound} 轮独立代码审阅。`,
            "dev_done",
          );
        }
      }

      // Optional explicit repair entry (from gate decision or finalize request_changes)
      if (typeof entryPoint === "object" && entryPoint.kind === "repair") {
        const latestReview = run.reviews[run.reviews.length - 1];
        const repairOk = await this.runRepairRound(
          run,
          {
            owners: entryPoint.owners,
            review: latestReview,
            instruction: entryPoint.instruction,
            includeNotes: entryPoint.includeNotes,
            serialContractHandoff: entryPoint.serialContractHandoff,
          },
          ctx,
        );
        if (ctx.abortController.signal.aborted) return;
        if (!repairOk.ok) {
          if (!repairOk.aborted) {
            if (repairOk.exhausted && repairOk.failedStage) {
              openSwitchGate(
                repairOk.failedStage,
                "repair",
                repairOk.error || "定向返修失败",
                repairOk.triedCandidates,
              );
            } else {
              await handlePipelineFailure(repairOk.error || "定向返修失败");
            }
          }
          return;
        }
      }

      // Phase 3: Review <-> Auto-Repair Loop
      if (entryPoint !== "summary") {
        while (!ctx.abortController.signal.aborted) {
          run.currentStage = "review";
          this.persistRun(run);

          const workspaceFingerprint = run.options.gateMode === "bot-auto" ? await this.captureWorkspaceFingerprint(run) : undefined;
          if (ctx.abortController.signal.aborted) return;
          const reviewPrompt = await this.buildReviewPrompt(run);
          if (ctx.abortController.signal.aborted) return;
          const reviewStageSubId = run.stages.review.activeSubRoomId;
          if (reviewStageSubId) {
            this.pendingSubmittedReviews.delete(reviewStageSubId);
          }

          const reviewRes = await this.executeStageWithFailover(run, "review", reviewPrompt, ctx, {
            validateResult: async (subRoomId, text) => {
              const fromTool = this.pendingSubmittedReviews.get(subRoomId);
              if (fromTool) {
                this.pendingSubmittedReviews.delete(subRoomId);
                return { ok: true, value: fromTool };
              }
              const extracted = extractReviewJsonFromText(text);
              if (!extracted) {
                return {
                  ok: false,
                  error: "审阅阶段未调用 tedcub_workflow_submit_review，且未找到 ```json:workflow-review 代码块",
                  correctionPrompt:
                    "你上一条回复缺少合法的结构化审阅结果。请立即调用 `tedcub_workflow_submit_review` 提交，或在回复末尾输出一个合法的 ```json:workflow-review 代码块（必填字段：verdict, summary, contractCheck, findings[], requiredChecks[]）。",
                };
              }
              const validated = validateAndNormalizeReviewOutput(extracted);
              if (!validated.ok) {
                return {
                  ok: false,
                  error: `审阅 JSON 校验失败：${validated.errors.join("；")}`,
                  correctionPrompt: `你提交的结构化审阅 JSON 存在字段/枚举错误：\n- ${validated.errors.join("\n- ")}\n请立即修正并重新调用 \`tedcub_workflow_submit_review\`（或重新输出完整合法的 \`\`\`json:workflow-review 代码块）。`,
                };
              }
              return {
                ok: true,
                value: {
                  raw: extracted as Record<string, unknown>,
                  normalized: validated.output,
                  blockingCount: validated.blockingCount,
                  noteCount: validated.noteCount,
                  changesRequestedWithoutBlockers: validated.changesRequestedWithoutBlockers,
                },
              };
            },
          });

          if (ctx.abortController.signal.aborted) return;
          if (!reviewRes.ok) {
            if (!reviewRes.aborted) {
              if (reviewRes.exhausted) {
                openSwitchGate(
                  "review",
                  "review",
                  `审阅阶段失败（严禁降级为 PASS）：${reviewRes.error}`,
                  reviewRes.triedCandidates,
                );
              } else {
                await handlePipelineFailure(`审阅阶段失败（严禁降级为 PASS）：${reviewRes.error}`);
              }
            }
            return;
          }

          const parsed = reviewRes.validated as {
            normalized: WorkflowReviewOutput;
            blockingCount: number;
            noteCount: number;
            changesRequestedWithoutBlockers: boolean;
          };

          const reviewRecord: WorkflowReviewRecord = {
            ...parsed.normalized,
            round: run.currentRound,
            subRoomId: reviewRes.subRoomId,
            blockingCount: parsed.blockingCount,
            noteCount: parsed.noteCount,
            recordedAt: new Date().toISOString(),
            ...(workspaceFingerprint ? { workspaceFingerprint } : {}),
          };
          const blockers = blockingFindings(reviewRecord.findings);
          const repairableBlockers = blockers.filter((finding) => finding.category !== "environment_blocker");
          const precedingDecision = [...run.gateDecisions].reverse().find((decision) =>
            decision.round === run.currentRound - 1 && decision.decidedBy === "project-bot" &&
            decision.baselineBlockingCount !== undefined);
          if (precedingDecision?.baselineBlockingCount !== undefined &&
              !run.reviews.some((review) => review.round === run.currentRound)) {
            const counters = run.operationalCounters ??= { botAutoHandoffRetriesUsed: 0, botAutoLongTaskContinuesUsed: 0 };
            counters.consecutiveStagnantBotInterventions =
              repairableBlockers.length === 0 || repairableBlockers.length < precedingDecision.baselineBlockingCount
                ? 0 : (counters.consecutiveStagnantBotInterventions ?? 0) + 1;
          }
          run.reviews.push(reviewRecord);
          const pendingIntervention = this.acceptedInterventionForReview(run);
          if (pendingIntervention) pendingIntervention.reviewResult = {
            round: reviewRecord.round, verdict: reviewRecord.verdict, blockingCount: reviewRecord.blockingCount,
            summary: reviewRecord.summary,
          };
          this.persistRun(run);
          this.emit({
            type: "workflow_review_recorded",
            revision: this.globalRevision,
            runId: run.runId,
            projectRoomId: run.projectRoomId,
            round: reviewRecord.round,
            review: structuredClone(reviewRecord),
          });
          if (ctx.abortController.signal.aborted) return;

          const maxBotAutoGateRounds = normalizeQuotaCount(
            run.options.maxBotAutoGateRounds,
            DEFAULT_MAX_BOT_AUTO_GATE_ROUNDS,
          );
          const botAutoGateRoundsUsed = run.extraBotAutoRepairsUsed || 0;

          const openReviewGate = async (gate: WorkflowGateState) => {
            if (!gate.humanOnly) {
              const fingerprint = await this.captureWorkspaceFingerprint(run);
              if (fingerprint) gate.openedWorkspaceFingerprint = fingerprint;
            }
            if (!ctx.abortController.signal.aborted && run.status === "running") this.openGate(run, gate);
          };
          if (blockers.length > 0 && repairableBlockers.length === 0) {
            const authority = this.hostVerificationAuthority(run);
            const gateId = `gate-r${run.currentRound}`;
            const allowedChoices: WorkflowGateChoice[] = ["re-review", "summarize", "stop", "instruct-contract"];
            if (!run.options.skipBackend) allowedChoices.push("instruct-backend");
            if (!run.options.skipFrontend) allowedChoices.push("instruct-frontend");
            await openReviewGate({
              gateId,
              baseGateId: gateId,
              gateKind: "host_verification",
              reopenAttempt: 0,
              round: run.currentRound,
              reason: `代码已就绪，仅待宿主机或外部验证证据。${authority.recommendedReason}`,
              humanOnly: authority.mustEscalateToHuman,
              recommendedChoice: "re-review",
              allowedChoices,
              summary: formatReviewHumanSummary(reviewRecord),
              blockingCount: reviewRecord.blockingCount,
              noteCount: reviewRecord.noteCount,
              openedAt: new Date().toISOString(),
              extraAutoRepairUsed: botAutoGateRoundsUsed,
              authority,
            });
            return;
          }

          const evolution = analyzeRoundEvolution(run.reviews);
          const environmentBlockerCount = blockers.length - repairableBlockers.length;
          const reviewSummary = formatReviewHumanSummary(reviewRecord) + (environmentBlockerCount > 0
            ? `\n\n仍有 ${environmentBlockerCount} 项环境阻断待补齐宿主机或外部验证证据。返修仅处理代码或契约问题。`
            : "");

          // Only code and contract blockers can be assigned to a skipped development side.
          const orphanBlockers = repairableBlockers.filter(
            (f) =>
              (f.owner === "frontend" && run.options.skipFrontend) ||
              (f.owner === "backend" && run.options.skipBackend),
          );
          if (orphanBlockers.length > 0) {
            const authority = evaluateReviewGateAuthority({
              gateMode: run.options.gateMode,
              needsFix: true,
              evolution,
              botAutoGateRoundsUsed,
              maxBotAutoGateRounds,
            });
            const gateId = `gate-orphan-r${run.currentRound}`;
            await openReviewGate({
              gateId,
              baseGateId: gateId,
              gateKind: "review",
              reopenAttempt: 0,
              round: run.currentRound,
              reason: `第 ${run.currentRound} 轮审阅发现 ${orphanBlockers.length} 条指向已跳过端的阻断问题（孤儿问题），需人工/项目 bot 介入`,
              humanOnly: authority.mustEscalateToHuman,
              recommendedChoice: "stop",
              allowedChoices: [
                "summarize",
                "fix-all",
                "instruct-backend",
                "instruct-frontend",
                "instruct-contract",
                "stop",
              ],
              summary: `${reviewSummary}\n\n${renderEvolutionSummary(evolution, authority)}`,
              blockingCount: reviewRecord.blockingCount,
              noteCount: reviewRecord.noteCount,
              openedAt: new Date().toISOString(),
              extraAutoRepairUsed: botAutoGateRoundsUsed,
              evolution,
              authority,
            });
            return;
          }

          // Case 1: blockingCount === 0 -> open gate
          if (reviewRecord.blockingCount === 0) {
            const authority = evaluateReviewGateAuthority({
              gateMode: run.options.gateMode,
              needsFix: false,
              evolution,
              botAutoGateRoundsUsed,
              maxBotAutoGateRounds,
            });
            const gateId = `gate-r${run.currentRound}`;
            const reason = parsed.changesRequestedWithoutBlockers
              ? `第 ${run.currentRound} 轮审阅无 P0/P1 阻断（模型标记了 CHANGES_REQUESTED），按规则不自动返修，交由关口确认收口`
              : `第 ${run.currentRound} 轮独立审阅通过（${reviewRecord.verdict}，P0/P1 为 0）`;
            await openReviewGate({
              gateId,
              baseGateId: gateId,
              gateKind: "review",
              reopenAttempt: 0,
              round: run.currentRound,
              reason,
              humanOnly: authority.mustEscalateToHuman,
              recommendedChoice: "summarize",
              allowedChoices: [
                "summarize",
                "fix-all",
                "instruct-frontend",
                "instruct-backend",
                "instruct-contract",
                "stop",
              ],
              summary: `${reviewSummary}\n\n${renderEvolutionSummary(evolution, authority)}`,
              blockingCount: 0,
              noteCount: reviewRecord.noteCount,
              openedAt: new Date().toISOString(),
              extraAutoRepairUsed: botAutoGateRoundsUsed,
              evolution,
              authority,
            });
            return;
          }

          const used = run.operationalCounters?.botInterventionsUsed ?? 0;
          const max = run.options.maxBotInterventions ?? DEFAULT_MAX_BOT_INTERVENTIONS;
          const afterRound = run.options.botInterventionAfterRound ?? DEFAULT_INTERVENTION_ROUND;
          const hasPersistentBlocker = persistentCoreBlockers(run.reviews).length > 0;
          const authorityForIntervention = evaluateReviewGateAuthority({
            gateMode: run.options.gateMode, needsFix: true, evolution, botAutoGateRoundsUsed, maxBotAutoGateRounds,
            botInterventionsUsed: used, maxBotInterventions: max, autoRoundsUsed: run.autoRoundsUsed,
            botInterventionAfterRound: afterRound, hasPersistentBlocker,
          });
          if (authorityForIntervention.gateKind === "bot_intervention") {
            const triggers = interventionTriggers(evolution, hasPersistentBlocker, run.autoRoundsUsed, afterRound);
            this.interventionPauses.add(run.runId);
            let quiescent: boolean;
            try {
              quiescent = await this.quiesceInterventionWriters(run);
            } finally {
              this.interventionPauses.delete(run.runId);
            }
            const openedWorkspaceFingerprint = quiescent ? await this.captureWorkspaceFingerprint(run) : undefined;
            if (ctx.abortController.signal.aborted || run.status !== "running") return;
            this.openBotIntervention(run, triggers, quiescent ? authorityForIntervention.recommendedReason :
              "仍有受管任务未安全退出，需主人处理后再继续。", !quiescent || authorityForIntervention.mustEscalateToHuman,
              authorityForIntervention, evolution, openedWorkspaceFingerprint);
            return;
          }

          // Close on the fuse or pause the automatic batch for a focused decision.
          if (
            this.convergenceFuseReason(run) ||
            evolution.consecutiveRegressionRounds >= 2 ||
            evolution.allCurrentBlockersAreNitpick
          ) {
            const authority = evaluateReviewGateAuthority({
              gateMode: run.options.gateMode,
              needsFix: true,
              evolution,
              botAutoGateRoundsUsed,
              maxBotAutoGateRounds,
            });
            const gateId = `gate-r${run.currentRound}`;
            const reason = evolution.allCurrentBlockersAreNitpick
              ? `第 ${run.currentRound} 轮核心流程已通，剩余 ${reviewRecord.blockingCount} 项均为边角挑刺，停止空转返修并交由关口决定收口`
              : run.options.gateMode === "human"
                ? `连续 ${evolution.consecutiveRegressionRounds} 轮返修引入新回归，交由主人拍板`
                : `连续 ${evolution.consecutiveRegressionRounds} 轮返修引入新回归，交由项目 Bot 定向诊断`;
            await openReviewGate({
              gateId,
              baseGateId: gateId,
              gateKind: "review",
              reopenAttempt: 0,
              round: run.currentRound,
              reason,
              humanOnly: authority.mustEscalateToHuman,
              recommendedChoice: evolution.allCurrentBlockersAreNitpick ? "summarize" : "stop",
              allowedChoices: [
                "summarize",
                "fix-all",
                "instruct-frontend",
                "instruct-backend",
                "instruct-contract",
                "stop",
              ],
              summary: `${reviewSummary}\n\n${renderEvolutionSummary(evolution, authority)}`,
              blockingCount: reviewRecord.blockingCount,
              noteCount: reviewRecord.noteCount,
              openedAt: new Date().toISOString(),
              extraAutoRepairUsed: botAutoGateRoundsUsed,
              evolution,
              authority,
            });
            return;
          }

          // Case 2: blockingCount > 0 && autoRoundsUsed < maxRounds -> automatic same-subroom repair
          if (run.autoRoundsUsed < run.options.maxRounds) {
            run.autoRoundsUsed += 1;
            run.currentRound += 1;
            const owners = Array.from(
              new Set(repairableBlockers.map((f) => f.owner)),
            ) as Array<"contract" | "backend" | "frontend">;

            this.postMotherRoomNotice(
              run,
              `工作流 ${formatWorkflowDisplayLabel(run)} 第 ${reviewRecord.round} 轮审阅发现 ${reviewRecord.blockingCount} 项阻断，已自动触发第 ${run.currentRound}/${run.options.maxRounds} 轮返修。\n\n依据：责任方 ${owners.join("、")}，摘要：${reviewRecord.summary}\n\n下一步：续接原阶段子房修复后自动进入复审。`,
              "auto_repair_started",
            );

            const repairRes = await this.runRepairRound(
              run,
              { owners, review: reviewRecord },
              ctx,
            );
            if (ctx.abortController.signal.aborted) return;
            if (!repairRes.ok) {
              if (!repairRes.aborted) {
                if (repairRes.exhausted && repairRes.failedStage) {
                  openSwitchGate(
                    repairRes.failedStage,
                    "repair",
                    repairRes.error || "自动返修阶段失败",
                    repairRes.triedCandidates,
                  );
                } else {
                  await handlePipelineFailure(repairRes.error || "自动返修阶段失败");
                }
              }
              return;
            }
            continue;
          }

          // Case 3: maxRounds reached with blockers still open -> evaluate evolution & authority
          const authority = evaluateReviewGateAuthority({
            gateMode: run.options.gateMode,
            needsFix: true,
            evolution,
            botAutoGateRoundsUsed,
            maxBotAutoGateRounds,
          });
          const gateId = `gate-r${run.currentRound}`;
          const recommendedChoice: WorkflowGateChoice = authority.mustEscalateToHuman
            ? "stop"
            : authority.recommendedAction === "summarize"
              ? "summarize"
              : authority.recommendedAction === "instruct-narrow"
                ? repairableBlockers[0]?.owner === "frontend"
                  ? "instruct-frontend"
                  : repairableBlockers[0]?.owner === "contract"
                    ? "instruct-contract"
                    : "instruct-backend"
                : "fix-all";
          await openReviewGate({
            gateId,
            baseGateId: gateId,
            gateKind: "review",
            reopenAttempt: 0,
            round: run.currentRound,
            reason: `已达到自动返修上限（${run.autoRoundsUsed}/${run.options.maxRounds} 轮），仍有 ${reviewRecord.blockingCount} 项 P0/P1 阻断未清零（${authority.recommendedReason}）`,
            humanOnly: authority.mustEscalateToHuman,
            recommendedChoice,
            allowedChoices: [
              "summarize",
              "fix-all",
              "instruct-frontend",
              "instruct-backend",
              "instruct-contract",
              "stop",
            ],
            summary: `${reviewSummary}\n\n${renderEvolutionSummary(evolution, authority)}`,
            blockingCount: reviewRecord.blockingCount,
            noteCount: reviewRecord.noteCount,
            openedAt: new Date().toISOString(),
            extraAutoRepairUsed: botAutoGateRoundsUsed,
            evolution,
            authority,
          });
          return;
        }
      }

      // Phase 4: Summary -> awaiting_final_review (NEVER auto commit / merge / push)
      if (ctx.abortController.signal.aborted) return;
      run.currentStage = "summary";
      const overlappingFiles = await scanOverlappingWorktreeFiles(
        run.worktrees.backend,
        run.worktrees.frontend,
      );
      if (ctx.abortController.signal.aborted) return;
      run.finalReview.overlappingFiles = overlappingFiles.filter((name) => !isCurrentContractMirror(run, name));
      this.persistRun(run);

      const summaryPrompt = await this.buildSummaryPrompt(run);
      const summaryRes = await this.executeStageWithFailover(run, "summary", summaryPrompt, ctx);
      if (ctx.abortController.signal.aborted) return;
      if (!summaryRes.ok) {
        if (!summaryRes.aborted) {
          if (summaryRes.exhausted) {
            openSwitchGate(
              "summary",
              "summary",
              `最终总结阶段失败：${summaryRes.error}`,
              summaryRes.triedCandidates,
            );
          } else {
            await handlePipelineFailure(`最终总结阶段失败：${summaryRes.error}`);
          }
        }
        return;
      }

      run.status = "awaiting_final_review";
      run.currentStage = null;
      run.finalReview.summarySubRoomId = summaryRes.subRoomId;
      run.finalReview.summaryExcerpt = excerptText(summaryRes.text, 1600);
      if (run.botInterventions?.length) run.rootCauseReport = this.interventionReport(run);

      // Phase 2 read-only retrospective: extract high-signal lessons draft (degrades gracefully, NEVER blocks).
      const runDir = path.dirname(this.store.getRunFilePath(run.projectSlug, run.runId));
      const extraLessonsDirs = this.resolveExtraLessonsDirs();
      run.retrospective = runWorkflowRetrospective({
        runId: run.runId,
        projectRoot: run.projectRoot,
        projectSlug: run.projectSlug,
        runDir,
        reviews: run.reviews,
        gateDecisions: run.gateDecisions,
        stages: run.stages,
        summaryText: summaryRes.text,
        extraLessonsDirs,
      });

      this.persistRun(run);

      this.emit({
        type: "workflow_terminal",
        revision: this.globalRevision,
        runId: run.runId,
        projectRoomId: run.projectRoomId,
        status: "awaiting_final_review",
        summaryExcerpt: run.finalReview.summaryExcerpt || undefined,
      });

      const overlapWarning =
        run.finalReview.overlappingFiles.length > 0
          ? `⚠️ 注意：前后端 worktree 存在重叠改动文件：${run.finalReview.overlappingFiles.join("、")}`
          : "前后端 worktree 无重叠修改文件。";
      this.postMotherRoomNotice(
        run,
        `工作流 ${formatWorkflowDisplayLabel(run)} 已完成全部开发与独立审阅，现停在「提交前总审」等待主人拍板（未执行任何 git commit / merge / push）。\n\n依据：${run.finalReview.summaryExcerpt || "已生成总审报告"}\n${overlapWarning}\n${run.rootCauseReport ?? ""}\n\n下一步：请在右侧「工作流」面板复核详情后选择「标记总审完成」「追加返修指示」或「清理 worktree」。`,
        "awaiting_final_review",
      );
    } catch (err) {
      if (!ctx.abortController.signal.aborted) {
        await handlePipelineFailure(`工作流运行异常：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async runRepairRound(
    run: WorkflowRunState,
    input: {
      owners: Array<"contract" | "backend" | "frontend">;
      review?: WorkflowReviewRecord;
      instruction?: string;
      includeNotes?: boolean;
      serialContractHandoff?: boolean;
    },
    ctx: RunExecutionContext,
  ): Promise<{
    ok: boolean;
    error?: string;
    aborted?: boolean;
    exhausted?: boolean;
    failedStage?: WorkflowStageId;
    triedCandidates?: WorkflowModelCandidate[];
  }> {
    if (ctx.abortController.signal.aborted) return { ok: false, aborted: true };
    const repair: RepairEntryPoint = {
      kind: "repair",
      owners: [...input.owners],
      instruction: input.instruction,
      includeNotes: input.includeNotes,
      serialContractHandoff: input.serialContractHandoff,
    };
    ctx.repair = repair;
    const state = run as RunnerRunState;
    // Persist the remaining owners before any stage starts. Startup recovery uses this same checkpoint.
    state.pausedRepair = repair;
    const reviseContract = repair.owners.includes("contract");
    const markBackend = !run.options.skipBackend && (repair.owners.includes("backend") || reviseContract);
    const markFrontend = !run.options.skipFrontend && (repair.owners.includes("frontend") || reviseContract);
    if (run.options.useWorktree && run.options.repairParallelMode !== "parallel" && markBackend && markFrontend) {
      repair.serialContractHandoff = true;
    }
    run.currentStage = "repair";
    if (reviseContract) run.stages.research.status = "awaiting_repair";
    if (markBackend) run.stages.backend.status = "awaiting_repair";
    if (markFrontend) run.stages.frontend.status = "awaiting_repair";
    this.persistRun(run);

    if (reviseContract) {
      const contractNote = [
        input.review ? formatReviewFindingsForRepair(input.review, "contract", Boolean(input.includeNotes)) : "",
        input.instruction || "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const res = await this.executeStageWithFailover(
        run,
        "research",
        this.buildResearchPrompt(run, contractNote || "请核对并修订前后端接口契约"),
        ctx,
        { onSuccess: () => {
          repair.owners = [];
          if (!run.options.skipBackend) repair.owners.push("backend");
          if (!run.options.skipFrontend) repair.owners.push("frontend");
        } },
      );
      if (ctx.abortController.signal.aborted) return { ok: false, aborted: true };
      if (!res.ok) {
        return {
          ok: false,
          error: res.error,
          aborted: res.aborted,
          exhausted: res.exhausted,
          failedStage: res.failedStage || "research",
          triedCandidates: res.triedCandidates,
        };
      }
    }

    const needBackend =
      !run.options.skipBackend && repair.owners.includes("backend");
    const needFrontend =
      !run.options.skipFrontend && repair.owners.includes("frontend");
    const finishOwner = (owner: "backend" | "frontend") => {
      repair.owners = repair.owners.filter((entry) => entry !== owner);
    };
    type RepairTaskResult = {
      ok: boolean;
      error?: string;
      aborted?: boolean;
      exhausted?: boolean;
      failedStage?: WorkflowStageId;
      triedCandidates?: WorkflowModelCandidate[];
    };
    const repairTasks: Array<() => Promise<RepairTaskResult>> = [];
    if (needBackend) {
      repairTasks.push(async () => {
        if (ctx.abortController.signal.aborted) return { ok: false, aborted: true };
        run.stages.backend.status = "awaiting_repair";
        this.persistRun(run);
        const r = await this.executeStageWithFailover(
          run,
          "backend",
          this.buildDevPrompt(run, "backend", {
            review: input.review,
            instruction: input.instruction,
            includeNotes: input.includeNotes,
          }),
          ctx,
          { onSuccess: () => finishOwner("backend") },
        );
        return {
          ok: r.ok,
          error: r.ok ? undefined : r.error,
          aborted: !r.ok ? r.aborted : false,
          exhausted: !r.ok ? r.exhausted : false,
          failedStage: !r.ok ? r.failedStage || "backend" : undefined,
          triedCandidates: !r.ok ? r.triedCandidates : undefined,
        };
      });
    }
    if (needFrontend) {
      repairTasks.push(async () => {
        if (ctx.abortController.signal.aborted) return { ok: false, aborted: true };
        let handoff = "";
        if (repair.serialContractHandoff) {
          this.interventionPauses.add(run.runId);
          try {
            if (!await this.quiesceInterventionWriters(run)) {
              return { ok: false, error: "双端返修交接前仍有受管任务未安全退出。" };
            }
            const signal = ctx.abortController.signal;
            signal.throwIfAborted();
            const denied = this.deniedPaths();
            const checkPolicy = () => this.assertUnchangedReadPolicy(denied);
            const file = path.join(this.runDirectory(run), `backend-contract-snapshot-r${run.currentRound}.md`);
            const snapshot = await (this.deps.materializeContractSnapshot ?? materializeContractSnapshot)(run, file, denied, checkPolicy);
            signal.throwIfAborted();
            checkPolicy();
            const existing = run.contractMirrors?.filter((item) => item.round === run.currentRound);
            const mirrors = existing?.length ? existing : await (this.deps.mirrorCleanSharedContracts ?? mirrorCleanSharedContracts)(
              run, signal, path.join(this.runDirectory(run), `contract-mirror-intent-r${run.currentRound}.json`), denied, checkPolicy,
            );
            signal.throwIfAborted();
            checkPolicy();
            if (!existing?.length) {
              (run.contractMirrors ??= []).push(...mirrors);
              this.persistRun(run);
            }
            const allowed = this.allowedWorkflowPaths(run, denied);
            handoff = [snapshot, ...mirrors.filter((item) => item.status !== "mirrored" && allowed(item.path)).map((item) =>
              `共享契约对齐警告：${item.path}（${item.status}）\n${item.reason ?? ""}`)].join("\n\n");
          } finally {
            this.interventionPauses.delete(run.runId);
          }
        }
        run.stages.frontend.status = "awaiting_repair";
        this.persistRun(run);
        const r = await this.executeStageWithFailover(
          run,
          "frontend",
          this.buildDevPrompt(run, "frontend", {
            review: input.review,
            instruction: [input.instruction, handoff].filter(Boolean).join("\n\n"),
            includeNotes: input.includeNotes,
          }),
          ctx,
          { onSuccess: () => finishOwner("frontend") },
        );
        return {
          ok: r.ok,
          error: r.ok ? undefined : r.error,
          aborted: !r.ok ? r.aborted : false,
          exhausted: !r.ok ? r.exhausted : false,
          failedStage: !r.ok ? r.failedStage || "frontend" : undefined,
          triedCandidates: !r.ok ? r.triedCandidates : undefined,
        };
      });
    }

    if (repairTasks.length === 0) return { ok: true };

    const results = run.options.useWorktree && !repair.serialContractHandoff
      ? await Promise.all(repairTasks.map((fn) => fn()))
      : await (async () => {
          const out: RepairTaskResult[] = [];
          for (const fn of repairTasks) {
            const one = await fn();
            out.push(one);
            if (!one.ok) break;
          }
          return out;
        })();

    const failed = results.find((r) => !r.ok);
    if (failed) return failed;
    delete state.pausedRepair;
    this.persistRun(run);
    return { ok: true };
  }

  /** Called by `tedcub_workflow_submit_review` tool (both Pi Harness and external CLI over MCP). */
  async submitStructuredReview(
    roomId: string,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; message: string; normalized?: WorkflowReviewOutput }> {
    const room = this.deps.kernel.getRoom(roomId);
    if (!room || room.subRoomOrigin !== "workflow" || room.workflowMeta?.stage !== "review") {
      return {
        ok: false,
        message: "当前房间不是工作流审阅阶段子房，无法调用 tedcub_workflow_submit_review。",
      };
    }
    const validated = validateAndNormalizeReviewOutput(payload);
    if (!validated.ok) {
      return {
        ok: false,
        message: `结构化审阅校验失败，请修正后重试：\n- ${validated.errors.join("\n- ")}`,
      };
    }
    this.pendingSubmittedReviews.set(roomId, {
      raw: payload,
      normalized: validated.output,
      blockingCount: validated.blockingCount,
      noteCount: validated.noteCount,
      changesRequestedWithoutBlockers: validated.changesRequestedWithoutBlockers,
    });
    const adjustNote = validated.verdictAdjusted
      ? "（检测到 P0/P1 阻断，已自动将 verdict 纠偏为 CHANGES_REQUESTED）"
      : "";
    return {
      ok: true,
      normalized: validated.output,
      message: `已记录结构化审阅结论：verdict=${validated.output.verdict}，阻断 ${validated.blockingCount} 条，建议 ${validated.noteCount} 条${adjustNote}。`,
    };
  }

  private hostVerificationAuthority(run: WorkflowRunState): WorkflowGateAuthority {
    return evaluateHostVerificationGateAuthority({
      gateMode: run.options.gateMode ?? "bot-auto",
      botAutoHostReReviewsUsed: run.operationalCounters?.botAutoHostReReviewsUsed ?? 0,
      maxBotAutoHostReReviews: normalizeQuotaCount(run.options.maxBotAutoHostReReviews,
        run.options.gateMode === "human" ? 3 : DEFAULT_MAX_BOT_AUTO_HOST_RE_REVIEWS),
    });
  }

  private async captureWorkspaceFingerprint(run: WorkflowRunState): Promise<string | undefined> {
    const roles = (["backend", "frontend"] as const).filter((role) =>
      role === "backend" ? !run.options.skipBackend : !run.options.skipFrontend);
    if (run.options.useWorktree && roles.some((role) => run.worktrees[role]?.status !== "active")) return undefined;
    const directories = [...new Set(roles.map((role) => this.resolveStageCwd(run, role)))].sort();
    if (!directories.length) return undefined;
    const fingerprints = await Promise.all(directories.map(fingerprintWorktreeContents));
    if (fingerprints.some((fingerprint) => fingerprint === undefined)) return undefined;
    return crypto.createHash("sha256").update(JSON.stringify(fingerprints)).digest("hex");
  }

  private hasCurrentReviewOf(run: WorkflowRunState, fingerprint: string | undefined): boolean {
    const review = run.reviews.at(-1);
    return fingerprint !== undefined && review?.round === run.currentRound && review.workspaceFingerprint === fingerprint;
  }

  private hasReviewedGateWorkspace(run: WorkflowRunState, gate: WorkflowGateState): boolean {
    return gate.round === run.currentRound && this.hasCurrentReviewOf(run, gate.openedWorkspaceFingerprint);
  }

  private async hostVerificationRepairSnapshot(
    run: WorkflowRunState,
  ): Promise<NonNullable<WorkflowGateDecision["hostVerificationRepair"]>> {
    const workspaceFingerprint = await this.captureWorkspaceFingerprint(run);
    return {
      hostAccess: run.options.hostAccess === true,
      ...(workspaceFingerprint ? { workspaceFingerprint } : {}),
    };
  }

  private acceptedInterventionForReview(run: WorkflowRunState) {
    const decision = run.gateDecisions.at(-1);
    if (decision?.gateKind !== "bot_intervention" || decision.round !== run.currentRound - 1 ||
        decision.choice === "stop" || decision.choice === "escalate") return undefined;
    return run.botInterventions?.find((record) => record.gateId === decision.gateId && record.resolvedAt && record.choice === decision.choice);
  }

  private reopenInterventionForHuman(
    run: WorkflowRunState, gate: WorkflowGateState, reopened: WorkflowGateState, detail: string,
    securityOverreach = false,
  ): void {
    const record = run.botInterventions?.find((item) => item.gateId === gate.gateId);
    const triggers = [...new Set<WorkflowBotInterventionTrigger>([
      ...(record?.triggers ?? gate.interventionTriggers ?? []), ...(securityOverreach ? ["security_overreach" as const] : []),
    ])];
    if (record && !record.resolvedAt) Object.assign(record, {
      resolvedAt: reopened.openedAt, diagnosis: detail, escalatedToHuman: true, triggers,
    });
    (run.botInterventions ??= []).push({
      gateId: reopened.gateId, round: gate.round, triggers, openedAt: reopened.openedAt, escalatedToHuman: true,
    });
    reopened.interventionTriggers = triggers;
    reopened.allowedChoices = reopened.allowedChoices.filter((choice) => choice !== "escalate");
    reopened.reason = detail;
    reopened.rootCauseReport = run.rootCauseReport = this.interventionReport(run, detail);
    this.openGate(run, reopened);
  }

  private rejectInterventionEdits(run: WorkflowRunState, gate: WorkflowGateState, detail: string, reason: string): WorkflowStopResult {
    if (gate.humanOnly) return { ok: false, statusCode: 403, message: detail };
    const reopened = checkAndReopenOnBotOverreach({
      ...gate,
      authority: gate.authority && {
        ...gate.authority,
        allowedBotChoices: gate.authority.allowedBotChoices.filter((choice) => choice !== "re-review"),
      },
    }, "re-review", reason).reopenedGate;
    if (!reopened) return { ok: false, statusCode: 403, message: detail };
    this.reopenInterventionForHuman(run, gate, reopened, detail, true);
    return { ok: false, statusCode: 403, message: detail, run: toWorkflowRunView(run) };
  }

  async recordGateWakeFailure(runId: string, gateId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (run?.status !== "waiting_gate" || run.activeGate?.gateId !== gateId || run.activeGate.humanOnly ||
        this.stoppingRuns.has(runId) || this.interventionVerifications.has(runId) ||
        this.pendingInterventionVerification(run)) return;
    const message = "后台诊断重试耗尽，未提交有效决定，工作流已停止并保留现场。";
    run.rootCauseReport = this.interventionReport(run, message);
    await this.beginStop(run, message);
  }

  private verificationFilesMatch(
    run: WorkflowRunState, files: NonNullable<WorkflowBotInterventionRecord["verification"]>["files"],
  ): boolean {
    const allowed = this.allowedWorkflowPaths(run, this.deniedPaths());
    return files.length > 0 && files.every((file) => {
      const tree = run.worktrees[file.role];
      if (tree?.status !== "active" || !allowed(file.path)) return false;
      try {
        return regularFileDigest(safeWorktreePath(tree.path, file.path)) === file.sha256;
      } catch {
        return false;
      }
    });
  }

  private verifiedInterventionMatches(run: WorkflowRunState, receipt: NonNullable<WorkflowBotInterventionRecord["verification"]>): boolean {
    return this.verificationFilesMatch(run, receipt.files) && receipt.checks.length > 0 && receipt.checks.every((check) =>
      check.passed && this.verificationFilesMatch(run, check.testFiles.map((file, index) => ({
        role: check.role, path: file, sha256: check.testFileDigests?.[index] ?? "",
      }))));
  }

  private pendingInterventionVerification(run: WorkflowRunState): WorkflowBotInterventionRecord | undefined {
    return run.botInterventions?.find(({ verification }) =>
      verification?.status === "running" || verification?.status === "recovery_required");
  }

  private interventionRollbackPath(run: WorkflowRunState): string {
    return path.join(this.runDirectory(run), "intervention-rollback.json");
  }

  private clearInterventionRollback(run: WorkflowRunState): void {
    try {
      fs.rmSync(this.interventionRollbackPath(run), { force: true });
    } catch (error) {
      console.warn(`[WorkflowRunner] Could not remove the completed intervention rollback journal for ${run.runId}`, error);
    }
  }

  private recoverInterventionVerification(run: WorkflowRunState): boolean {
    const record = this.pendingInterventionVerification(run);
    const receipt = record?.verification;
    if (!record || !receipt) return true;
    const unresolved = restoreInterventionEdits(run, this.interventionRollbackPath(run), record.gateId,
      receipt.files, this.allowedWorkflowPaths(run, this.deniedPaths()));
    if (unresolved.length === 0 && receipt.files.length > 0) {
      const previousStatus = receipt.status;
      receipt.status = "failed";
      try {
        this.persistRun(run);
      } catch (error) {
        receipt.status = previousStatus;
        throw error;
      }
      this.clearInterventionRollback(run);
      return true;
    }
    if (receipt.status === "recovery_required") return false;
    receipt.status = "recovery_required";
    const files = unresolved.map((item) => `${item.role}/${item.path}`).join("、") || "账本未记录改动文件";
    const detail = `直接修复的验证未完成，无法确认这些文件可安全回滚：${files}。请核查工作树。安全回滚完成前只能停止工作流并保留现场。`;
    const gate = run.activeGate;
    if (gate?.gateKind === "bot_intervention") {
      const reopened: WorkflowGateState = {
        ...gate, gateId: `${gate.gateId}-recovery`, humanOnly: true, openedAt: new Date().toISOString(),
        authority: gate.authority && {
          ...gate.authority, authority: "human", mustEscalateToHuman: true, allowedBotChoices: [],
          recommendedAction: "human-review", recommendedReason: detail,
        },
      };
      this.reopenInterventionForHuman(run, gate, reopened, detail);
    } else {
      run.rootCauseReport = this.interventionReport(run, detail);
      this.persistRun(run);
      this.postMotherRoomNotice(run, `工作流 ${formatWorkflowDisplayLabel(run)}\n\n${run.rootCauseReport}`, "gate_reopened_human");
    }
    return false;
  }

  private async verifyIntervention(
    run: WorkflowRunState, gate: WorkflowGateState, reason: string, edits: unknown, testInput: unknown,
  ): Promise<WorkflowStopResult> {
    const record = run.botInterventions?.find((item) => item.gateId === gate.gateId && !item.resolvedAt);
    if (!record || !this.hasActiveInterventionWorktree(run) ||
        record.verification?.status === "passed" || record.verification?.status === "running") {
      return { ok: false, statusCode: 409, message: "当前关口无法准备新的直接修复，请核对已有回执或选择定向返修。" };
    }
    const denied = this.deniedPaths();
    const allowed = this.allowedWorkflowPaths(run, denied);
    const requested = testInput as { backend?: unknown; frontend?: unknown } | undefined;
    const testPlan = new Map<"backend" | "frontend", string[]>();
    this.interventionVerifications.add(run.runId);
    try {
      const prepared = prepareInterventionEdits(run, edits, allowed, (roles) => {
        for (const role of roles) testPlan.set(role, interventionTestFiles(run, role, requested?.[role], allowed));
      });
      prepared.saveRollback(this.interventionRollbackPath(run), gate.gateId);
      const receipt = record.verification = {
        status: "running", files: prepared.files, checks: [],
      } as NonNullable<WorkflowBotInterventionRecord["verification"]>;
      let passed = false;
      try {
        this.persistRun(run);
        prepared.apply();
        for (const [role, testFiles] of testPlan) {
          this.assertUnchangedReadPolicy(denied);
          const cwd = run.worktrees[role]!.path;
          const testFileDigests = testFiles.map((file) => regularFileDigest(safeWorktreePath(cwd, file)) ?? "");
          let testsPassed = 0;
          try {
            testsPassed = await (this.deps.runInterventionTests ?? runInterventionTests)({
              cwd, testFiles, controlDirectory: this.runDirectory(run),
              isDeniedPath: (absolutePath) => absolutePath !== cwd && !allowed(path.relative(cwd, absolutePath)),
            });
          } catch {
            // Retain a failed receipt without forwarding arbitrary subprocess output.
          }
          receipt.checks.push({ role, testFiles, testFileDigests, passed: testsPassed > 0, testsPassed, checkedAt: new Date().toISOString() });
          if (testsPassed <= 0) break;
        }
        this.assertUnchangedReadPolicy(denied);
        passed = receipt.checks.length === testPlan.size &&
          this.verifiedInterventionMatches(run, receipt) && run.activeGate === gate;
      } finally {
        if (passed) {
          receipt.status = "passed";
          try {
            this.persistRun(run);
          } catch (error) {
            receipt.status = "running";
            throw error;
          }
          this.clearInterventionRollback(run);
        } else {
          this.recoverInterventionVerification(run);
        }
      }
      return passed
        ? { ok: true, statusCode: 202, message: `定向测试已通过，请使用同一 gateId 提交直接复审。回执：${JSON.stringify(receipt.checks)}`, run: toWorkflowRunView(run) }
        : { ok: false, statusCode: 409, message: receipt.status === "recovery_required"
          ? run.activeGate?.reason ?? "直接修复无法安全回滚，请主人核查工作树。"
          : "定向测试失败、不可运行或修复内容有变，请选择定向返修。", run: toWorkflowRunView(run) };
    } catch (error) {
      if (error instanceof InterventionEditDenied) return this.rejectInterventionEdits(run, gate, error.message, reason);
      return { ok: false, statusCode: 409, message: error instanceof Error ? error.message : String(error) };
    } finally {
      this.interventionVerifications.delete(run.runId);
    }
  }

  async answerGate(input: {
    runId: string;
    gateId: string;
    choice: WorkflowGateChoice;
    decidedBy: WorkflowGateDecidedBy;
    reason?: string;
    switchModel?: WorkflowModelCandidate;
    interventionEdits?: unknown;
    interventionTests?: unknown;
  }): Promise<{ ok: boolean; statusCode: number; message: string; run?: WorkflowRunState }> {
    const run = this.runs.get(input.runId);
    if (!run) {
      return { ok: false, statusCode: 404, message: `未找到工作流 run：${input.runId}` };
    }
    const gate = run.activeGate;
    if (this.stoppingRuns.has(run.runId) || run.status !== "waiting_gate" || !gate) {
      return { ok: false, statusCode: 409, message: `工作流 ${formatWorkflowDisplayLabel(run)} 当前没有打开的关口。` };
    }
    if (this.interventionVerifications.has(run.runId)) {
      return { ok: false, statusCode: 409, message: "干预验证仍在运行，请在验证退出后作答。" };
    }
    const hostGate = gate.gateKind === "host_verification";
    const interventionGate = gate.gateKind === "bot_intervention";
    const gateMatches =
      gate.gateId === input.gateId ||
      (!hostGate && !interventionGate && input.decidedBy === "human" && Boolean(gate.baseGateId) && gate.baseGateId === input.gateId);
    if (!gateMatches) {
      return {
        ok: false,
        statusCode: 409,
        message: `关口 ID 不匹配：当前为 ${gate.gateId}，收到 ${input.gateId}。`,
      };
    }
    if (this.pendingInterventionVerification(run) &&
        (input.decidedBy !== "human" || (input.choice !== "stop" && !this.recoverInterventionVerification(run)))) {
      return {
        ok: false, statusCode: input.decidedBy === "human" ? 409 : 403,
        message: "直接修复尚未安全回滚，请由主人核查工作树或停止工作流。", run: toWorkflowRunView(run),
      };
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    const bot = input.decidedBy === "project-bot";
    if (bot) {
      const authority = gate.authority;
      if (run.options.gateMode === "human" || gate.humanOnly || authority?.mustEscalateToHuman ||
          authority?.authority === "human" || gate.gateKind === "switch" || gate.gateKind === "longtask-input") {
        const rejection = checkAndReopenOnBotOverreach({ ...gate, humanOnly: true }, input.choice, reason);
        if (rejection.reopenedGate) {
          if (interventionGate) {
            gate.rejectedBotAnswers = rejection.reopenedGate.rejectedBotAnswers;
            this.persistRun(run);
          } else {
            this.openGate(run, rejection.reopenedGate);
          }
        }
        return { ok: false, statusCode: 403, message: "当前关口仅允许主人作答。", run: toWorkflowRunView(run) };
      }
      if (!(authority?.allowedBotChoices ?? gate.allowedChoices).includes(input.choice)) {
        const missingReview = input.choice === "summarize" && !this.hasReviewedGateWorkspace(run, gate);
        const message = (missingReview ? "工作区缺少匹配的独立审阅，无法签署。" : "") +
          `允许动作：${(authority?.allowedBotChoices ?? gate.allowedChoices).join("、")}。请在同一关口修正。`;
        if (!authority?.convergenceFuseTriggered) {
          return { ok: false, statusCode: 409, message, run: toWorkflowRunView(run) };
        }
        const continuationChoices: WorkflowGateChoice[] = ["fix-all", "instruct-backend", "instruct-frontend", "instruct-contract", "re-review"];
        if (!continuationChoices.includes(input.choice)) {
          return { ok: false, statusCode: 409, message, run: toWorkflowRunView(run) };
        }
        const now = new Date().toISOString();
        (gate.rejectedBotAnswers ??= []).push({
          wait: gate.gateId, choice: input.choice, reason: reason || undefined,
          cause: [authority.convergenceFuseReason ?? "convergence_fuse"], rejectedAt: now,
        });
        authority.fuseSoftRetries = (authority.fuseSoftRetries ?? 0) + 1;
        if (authority.fuseSoftRetries >= 2) {
          const stopReason = "防烧光保险丝兜底止损";
          const decision: WorkflowGateDecision = {
            gateId: gate.gateId, gateKind: gate.gateKind, round: gate.round, choice: "stop", decidedBy: "project-bot",
            reason: stopReason, decidedAt: now, rejectedBotAnswers: structuredClone(gate.rejectedBotAnswers),
          };
          run.gateDecisions.push(decision);
          const evolution = gate.evolution ?? analyzeRoundEvolution(run.reviews);
          run.rootCauseReport = `${this.interventionReport(run, stopReason)}\n\n${renderEvolutionSummary(evolution, authority)}`;
          this.persistRun(run, false);
          return this.beginStop(run, stopReason, decision);
        }
        this.persistRun(run);
        return { ok: false, statusCode: 409, message: `防烧光保险丝已触发。${message}`, run: toWorkflowRunView(run) };
      }
    }
    if ((hostGate && input.choice === "fix-all") || !gate.allowedChoices.includes(input.choice)) {
      return {
        ok: false,
        statusCode: 400,
        message: `关口动作非法：${input.choice}，允许值：${gate.allowedChoices.join(", ")}`,
      };
    }
    const directedRepair = input.choice === "instruct-frontend" ||
      input.choice === "instruct-backend" || input.choice === "instruct-contract";
    if (interventionGate && input.choice !== "stop" && !reason) {
      return { ok: false, statusCode: 400, message: "干预动作需要在 reason 中提供根因与处理依据。" };
    }
    if (interventionGate && input.choice !== "stop" && input.choice !== "escalate" &&
        (run.longTasks?.some((task) => task.status === "running") || this.pendingLongTaskLaunches.has(run.runId))) {
      return { ok: false, statusCode: 409, message: "受管任务仍在运行，请先确认任务已退出。" };
    }
    if (input.choice === "re-review" && !reason) {
      return { ok: false, statusCode: 400, message: hostGate
        ? "直接复审需要在 reason 中填写宿主机验证回执路径与摘要。"
        : "直接复审需要在 reason 中填写复审依据与验证证据。" };
    }
    if (directedRepair && !reason) {
      return {
        ok: false,
        statusCode: 400,
        message: `选择 ${input.choice} 时必须在 reason 中写明具体返修或修订指示。`,
      };
    }

    if (bot && input.choice === "summarize") {
      if (Array.from(reason).length < 20) {
        return { ok: false, statusCode: 400, message: "summarize 的审查结论至少需要 20 字。" };
      }
      const fingerprint = await this.captureWorkspaceFingerprint(run);
      if (this.stoppingRuns.has(run.runId) || run.status !== "waiting_gate" || run.activeGate !== gate ||
          this.interventionVerifications.has(run.runId) || this.pendingInterventionVerification(run)) {
        return { ok: false, statusCode: 409, message: "关口或验证状态已变更，请重新读取当前状态。" };
      }
      const verification = run.botInterventions?.find((record) => record.gateId === gate.gateId)?.verification;
      const workspaceMatches = this.hasReviewedGateWorkspace(run, gate) && fingerprint === gate.openedWorkspaceFingerprint;
      const summarizeAllowed = (gate.authority?.allowedBotChoices ?? gate.allowedChoices).includes("summarize");
      if (!workspaceMatches || !summarizeAllowed || verification?.status === "passed" ||
          run.longTasks?.some((task) => task.status === "running") || this.pendingLongTaskLaunches.has(run.runId)) {
        if (!workspaceMatches && gate.authority) {
          this.applyBotGatePolicy(run, gate, true);
          this.persistRun(run);
        }
        const canReview = gate.authority?.allowedBotChoices.includes("re-review");
        const message = "工作区内容变化、无法核实或仍有写入任务。" + (canReview
          ? "请确认写入已退出，再进入独立 re-review。"
          : "当前 Bot 无法启动复审，请选择 stop 或 escalate。");
        return { ok: false, statusCode: 409, message, run: toWorkflowRunView(run) };
      }
    }

    let hostVerificationRepair: WorkflowGateDecision["hostVerificationRepair"];
    if (hostGate && directedRepair) {
      hostVerificationRepair = await this.hostVerificationRepairSnapshot(run);
      if (this.stoppingRuns.has(run.runId) || run.status !== "waiting_gate" || run.activeGate !== gate) {
        return { ok: false, statusCode: 409, message: "关口已变更，请刷新当前运行状态后再作答。" };
      }
      const previous = [...run.gateDecisions].reverse().find((decision) =>
        decision.gateKind === "host_verification" && decision.hostVerificationRepair,
      );
      const previousSnapshot = previous?.hostVerificationRepair;
      if (previous && previousSnapshot && previousSnapshot.hostAccess === hostVerificationRepair.hostAccess) {
        const environmentBlockersAt = (round: number) => blockingFindings(run.reviews.find((review) => review.round === round)?.findings)
          .filter((finding) => finding.category === "environment_blocker");
        const currentBlockers = environmentBlockersAt(gate.round);
        const { matched } = matchRoundFindings(environmentBlockersAt(previous.round), currentBlockers);
        const codeChanged = previousSnapshot.workspaceFingerprint && hostVerificationRepair.workspaceFingerprint &&
          previousSnapshot.workspaceFingerprint !== hostVerificationRepair.workspaceFingerprint;
        if (currentBlockers.length > 0 && matched.size === currentBlockers.length && !codeChanged) {
          return {
            ok: false,
            statusCode: 409,
            message: "同一环境阻塞已安排过定向返修，未确认工作区内容或宿主访问能力有变化。请补齐宿主机验证回执后选择直接复审。",
          };
        }
      }
    }

    const prepare = input.interventionEdits !== undefined || input.interventionTests !== undefined;
    if (prepare && (!interventionGate || input.choice !== "re-review")) {
      return { ok: false, statusCode: 400, message: "定向验证仅用于干预关口的直接复审。" };
    }
    let changedFiles: { backend: string[]; frontend: string[] } | undefined;
    if (interventionGate && input.choice === "re-review") {
      if (prepare) return this.verifyIntervention(run, gate, reason, input.interventionEdits, input.interventionTests);
      const verification = run.botInterventions?.find((record) => record.gateId === gate.gateId)?.verification;
      let readOnlyReview = false;
      if (!verification && bot) {
        readOnlyReview = Boolean(gate.interventionTriggers?.includes("manual_pause")) || !this.hasReviewedGateWorkspace(run, gate);
        if (!readOnlyReview) {
          const fingerprint = await this.captureWorkspaceFingerprint(run);
          if (this.stoppingRuns.has(run.runId) || run.status !== "waiting_gate" || run.activeGate !== gate ||
              this.interventionVerifications.has(run.runId) || this.pendingInterventionVerification(run) ||
              run.botInterventions?.find((record) => record.gateId === gate.gateId)?.verification ||
              run.longTasks?.some((task) => task.status === "running") || this.pendingLongTaskLaunches.has(run.runId)) {
            return { ok: false, statusCode: 409, message: "关口、任务或验证状态已变更，请重新读取当前状态。" };
          }
          readOnlyReview = fingerprint !== gate.openedWorkspaceFingerprint;
        }
      }
      if (verification?.status === "passed" && this.verifiedInterventionMatches(run, verification)) {
        changedFiles = {
          backend: verification.files.filter((file) => file.role === "backend").map((file) => file.path),
          frontend: verification.files.filter((file) => file.role === "frontend").map((file) => file.path),
        };
      } else if (!readOnlyReview) {
        return { ok: false, statusCode: 409, message: "直接复审需要当前关口实际改动与通过的定向测试回执，请先提交替换和测试文件，或选择定向返修。" };
      }
    }

    let normalizedSwitchModel: WorkflowModelCandidate | undefined;
    if (input.choice === "switch-model") {
      if (!gate.failedStage) {
        return {
          ok: false,
          statusCode: 400,
          message: `当前关口未记录失败阶段，无法执行 switch-model。`,
        };
      }
      const mode = input.switchModel?.mode?.trim() || "";
      const model = input.switchModel?.model?.trim() || "";
      if (!mode || !model) {
        return {
          ok: false,
          statusCode: 400,
          message: `选择 switch-model 时必须提供有效的 switchModel（包含 mode 与 model）。`,
        };
      }
      if (this.deps.getEnabledModes) {
        const enabled = this.deps.getEnabledModes();
        if (!enabled.has(mode)) {
          return {
            ok: false,
            statusCode: 400,
            message: `目标接替模型的引擎模式「${mode}」当前未启用，请选择已启用的模式。`,
          };
        }
      }
      normalizedSwitchModel = {
        mode,
        model,
        ...(input.switchModel?.baseUrl?.trim() ? { baseUrl: input.switchModel.baseUrl.trim() } : {}),
        ...(input.switchModel?.effort ? { effort: input.switchModel.effort } : {}),
      };
    }

    const decision: WorkflowGateDecision = {
      gateId: gate.gateId,
      ...(gate.gateKind ? { gateKind: gate.gateKind } : {}),
      round: gate.round,
      choice: input.choice,
      decidedBy: input.decidedBy,
      ...(reason ? { reason } : {}),
      ...(bot && (directedRepair || input.choice === "fix-all" || input.choice === "re-review") ? {
        baselineBlockingCount: blockingFindings(run.reviews.at(-1)?.findings)
          .filter((finding) => finding.category !== "environment_blocker").length,
      } : {}),
      ...(hostVerificationRepair ? { hostVerificationRepair } : {}),
      ...(normalizedSwitchModel ? { switchModel: normalizedSwitchModel } : {}),
      ...(gate.authority ? { authority: gate.authority.authority } : {}),
      ...(gate.authority ? { mustEscalateToHuman: gate.authority.mustEscalateToHuman } : {}),
      ...(gate.authority?.escalationReasons?.length
        ? { escalationReasons: [...gate.authority.escalationReasons] }
        : {}),
      ...(gate.rejectedBotAnswers?.length
        ? { rejectedBotAnswers: structuredClone(gate.rejectedBotAnswers) }
        : {}),
      decidedAt: new Date().toISOString(),
    };

    run.gateDecisions.push(decision);
    if (interventionGate) {
      const record = run.botInterventions?.find((item) => item.gateId === gate.gateId && !item.resolvedAt);
      if (record) Object.assign(record, {
        choice: input.choice, decidedBy: input.decidedBy, resolvedAt: decision.decidedAt,
        reason, diagnosis: reason, changedFiles, escalatedToHuman: input.choice === "escalate" || gate.humanOnly,
      });
      if (input.choice !== "escalate") delete run.pausedRepair;
    }
    if (input.choice === "escalate") {
      const detail = reason || "项目 Bot 主动请求主人处理。";
      const escalated: WorkflowGateState = {
        ...gate, gateId: `${gate.gateId}-human`, humanOnly: true, openedAt: decision.decidedAt,
        reason: detail, rootCauseReport: run.rootCauseReport = this.interventionReport(run, detail),
        allowedChoices: gate.allowedChoices.filter((choice) => choice !== "escalate"),
        authority: gate.authority && {
          ...gate.authority, authority: "human", mustEscalateToHuman: true, allowedBotChoices: [],
          escalationReasons: ["bot_requested_escalation"],
          recommendedAction: "human-review", recommendedReason: detail,
        },
      };
      if (interventionGate) this.reopenInterventionForHuman(run, gate, escalated, detail);
      else this.openGate(run, escalated);
      this.emit({ type: "workflow_gate_resolved", revision: this.globalRevision,
        runId: run.runId, projectRoomId: run.projectRoomId, gateId: gate.gateId, decision });
      return { ok: true, statusCode: 200, message: "已提交根因报告并转给主人处理。", run: toWorkflowRunView(run) };
    }
    if (bot && input.choice === "summarize") {
      run.finalReview.botSignoff = { decidedAt: decision.decidedAt, round: gate.round, gateId: gate.gateId, summary: reason };
    }
    run.activeGate = null;

    if (input.choice === "stop") {
      return this.beginStop(run, reason || undefined, decision);
    }

    run.status = "running";
    let repair: RepairEntryPoint | undefined;
    if (directedRepair || input.choice === "fix-all") {
      const owners: RepairEntryPoint["owners"] = [];
      if (input.choice === "instruct-backend") owners.push("backend");
      else if (input.choice === "instruct-frontend") owners.push("frontend");
      else if (input.choice === "instruct-contract") owners.push("contract");
      else {
        const findings = blockingFindings(run.reviews.at(-1)?.findings);
        if (findings.some((finding) => finding.category === "environment_blocker")) {
          owners.push(...new Set(findings.filter((finding) => finding.category !== "environment_blocker")
            .map((finding) => finding.owner)));
        } else {
          if (!run.options.skipBackend) owners.push("backend");
          if (!run.options.skipFrontend) owners.push("frontend");
        }
      }
      repair = { kind: "repair", owners, instruction: decision.reason, includeNotes: input.choice === "fix-all" };
      run.pausedRepair = repair;
      run.currentRound += 1;
      run.currentStage = "repair";
    }
    if (input.choice === "re-review") {
      run.currentRound += 1;
      run.currentStage = "review";
    }
    if (input.choice === "summarize") run.currentStage = "summary";
    run.operationalCounters = run.operationalCounters || {
      botAutoHandoffRetriesUsed: 0,
      botAutoLongTaskContinuesUsed: 0,
    };
    if (input.decidedBy === "project-bot") {
      if (interventionGate) {
        run.operationalCounters.botInterventionsUsed = (run.operationalCounters.botInterventionsUsed ?? 0) + 1;
      } else if (
        (gate.gateKind === "review" || !gate.gateKind) &&
        (input.choice === "fix-all" ||
          input.choice === "instruct-backend" ||
          input.choice === "instruct-frontend" ||
          input.choice === "instruct-contract")
      ) {
        run.extraBotAutoRepairsUsed = (run.extraBotAutoRepairsUsed || 0) + 1;
      } else if (hostGate && input.choice === "re-review") {
        run.operationalCounters.botAutoHostReReviewsUsed = (run.operationalCounters.botAutoHostReReviewsUsed ?? 0) + 1;
      } else if (gate.gateKind === "handoff" && input.choice === "retry") {
        run.operationalCounters.botAutoHandoffRetriesUsed += 1;
      } else if (gate.gateKind === "longtask-limit" && input.choice === "continue") {
        run.operationalCounters.botAutoLongTaskContinuesUsed += 1;
      }
    }

    this.persistRun(run);
    this.emit({
      type: "workflow_gate_resolved",
      revision: this.globalRevision,
      runId: run.runId,
      projectRoomId: run.projectRoomId,
      gateId: gate.gateId,
      decision,
    });

    if (input.choice === "re-review") {
      this.launchPipelineLoop(run.runId, "review");
    } else if (input.choice === "summarize") {
      this.launchPipelineLoop(run.runId, "summary");
    } else if (repair) {
      this.launchPipelineLoop(run.runId, repair);
    } else if (input.choice === "switch-model" && gate.failedStage && normalizedSwitchModel) {
      const targetStage = gate.failedStage;
      run.options.models = {
        ...(run.options.models || {}),
        [targetStage]: normalizedSwitchModel,
      };
      run.stages[targetStage].status = "pending";
      run.stages[targetStage].queueReason = null;
      this.persistRun(run);
      this.postMotherRoomNotice(
        run,
        `工作流 ${formatWorkflowDisplayLabel(run)} 已按主人选择切换阶段「${STAGE_LABEL_ZH[targetStage]}」模型为 ${normalizedSwitchModel.mode}/${normalizedSwitchModel.model}，正在复用原工作区接替继续。`,
        "gate_switch_model",
      );
      this.launchPipelineLoop(run.runId, this.resolveRetryEntryPoint(run, gate));
    } else if (input.choice === "retry") {
      if (gate.failedStage) {
        run.stages[gate.failedStage].status = "pending";
        run.stages[gate.failedStage].queueReason = null;
        this.persistRun(run);
      }
      this.launchPipelineLoop(run.runId, this.resolveRetryEntryPoint(run, gate));
    }

    return {
      ok: true,
      statusCode: 200,
      message: `关口 ${gate.gateId} 已按「${input.choice}」推进。`,
      run: toWorkflowRunView(run),
    };
  }

  private resolveRetryEntryPoint(
    run: RunnerRunState,
    gate?: WorkflowGateState,
  ):
    | "research"
    | "dev"
    | "review"
    | "summary"
    | RepairEntryPoint {
    const ep = gate?.failedEntryPoint;
    if (ep === "research" || ep === "dev" || ep === "review" || ep === "summary") {
      return ep;
    }
    if (ep === "repair") {
      if (run.pausedRepair?.owners.length) return run.pausedRepair;
      const owners: Array<"contract" | "backend" | "frontend"> = [];
      if (gate?.failedStage === "research") owners.push("contract");
      else if (gate?.failedStage === "backend") owners.push("backend");
      else if (gate?.failedStage === "frontend") owners.push("frontend");
      else {
        if (!run.options.skipBackend && run.stages.backend.status !== "done") owners.push("backend");
        if (!run.options.skipFrontend && run.stages.frontend.status !== "done") owners.push("frontend");
      }
      if (owners.length > 0) {
        return { kind: "repair", owners };
      }
      return "review";
    }
    if (run.currentStage === "summary") return "summary";
    if (run.currentStage === "review") return "review";
    if (run.currentStage === "repair") {
      if (run.pausedRepair) return run.pausedRepair.owners.length > 0 ? run.pausedRepair : "review";
      const owners: Array<"contract" | "backend" | "frontend"> = [];
      if (run.stages.research.status !== "done") owners.push("contract");
      if (!run.options.skipBackend && run.stages.backend.status !== "done") owners.push("backend");
      if (!run.options.skipFrontend && run.stages.frontend.status !== "done") owners.push("frontend");
      if (owners.length > 0) {
        return { kind: "repair", owners };
      }
      return "review";
    }
    if (run.currentStage === "dev") {
      return run.stages.research.status === "done" ? "dev" : "research";
    }
    return run.stages.research.status === "done" ? "dev" : "research";
  }

  async resumeRun(runId: string): Promise<{ ok: boolean; statusCode: number; message: string; run?: WorkflowRunState }> {
    const pendingTimer = this.pendingAutoResumeTimers.get(runId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingAutoResumeTimers.delete(runId);
    }
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, statusCode: 404, message: `未找到工作流 run：${runId}` };
    }
    if (this.stoppingRuns.has(runId)) {
      return {
        ok: false,
        statusCode: 409,
        message: `工作流 ${runId} 当前状态为 ${run.status}，仅 paused 状态支持恢复执行。`,
      };
    }
    const settling = this.execContexts.get(runId)?.settled;
    if (run.status === "paused" && settling) {
      // The cancelled turn still owns its room and provider slot until its loop exits.
      await settling;
    }
    if (this.stoppingRuns.has(runId) || this.interventionPauses.has(runId) || run.status !== "paused" ||
        !this.recoverInterventionVerification(run)) {
      return {
        ok: false,
        statusCode: 409,
        message: `工作流 ${runId} 当前状态为 ${run.status}，仅 paused 状态支持恢复执行。`,
      };
    }
    if (!run.options.useWorktree) {
      const conflict = this.hasActiveDirectWriteConflict(run.projectRoot, run.runId);
      if (conflict) {
        return {
          ok: false,
          statusCode: 409,
          message: `无法恢复：工作区正被非 worktree 工作流 ${conflict.runId} 占用。`,
        };
      }
    }

    const entry = this.resolveRetryEntryPoint(run);
    const pausedStages = new Set(WORKFLOW_STAGE_ORDER.filter((stage) => {
      const state = run.stages[stage];
      const attempt = state.attempts.at(-1);
      return state.status === "pending" && attempt?.outcome === "aborted" &&
        attempt.error === USER_PAUSE_ABORT && attempt.subRoomId === state.activeSubRoomId;
    }));
    run.status = "running";
    run.pauseReason = null;
    this.persistRun(run);

    const entryLabel = typeof entry === "string" ? entry : `repair(${entry.owners.join(",")})`;

    this.launchPipelineLoop(run.runId, entry, pausedStages);
    return {
      ok: true,
      statusCode: 200,
      message: `工作流 ${runId} 已从「${entryLabel}」阶段恢复执行。`,
      run: toWorkflowRunView(run),
    };
  }

  async pauseForIntervention(runId: string, reason: string): Promise<WorkflowStopResult> {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, statusCode: 404, message: "工作流不存在。" };
    if (!reason.trim()) return { ok: false, statusCode: 400, message: "暂停干预需要说明原因。" };
    if (run.status !== "running" || this.stoppingRuns.has(runId) || this.interventionPauses.has(runId)) {
      return { ok: false, statusCode: 409, message: "仅可对当前正在运行的工作流发起干预暂停。" };
    }
    const settled = this.execContexts.get(runId)?.settled;
    this.interventionPauses.add(runId);
    try {
      const paused = await this.pauseRun(runId, reason);
      if (!paused.ok) return paused;
      await settled;
      if (this.stoppingRuns.has(runId) || this.runs.get(runId)?.status !== "paused") {
        return { ok: false, statusCode: 409, message: "等待退场期间工作流状态已变更。" };
      }
      const quiet = await this.quiesceInterventionWriters(run);
      if (this.stoppingRuns.has(runId) || this.runs.get(runId)?.status !== "paused") {
        return { ok: false, statusCode: 409, message: "等待受管任务期间工作流状态已变更。" };
      }
      const humanOnly = !quiet || run.options.gateMode === "human";
      const fingerprint = humanOnly ? undefined : await this.captureWorkspaceFingerprint(run);
      if (this.stoppingRuns.has(runId) || this.runs.get(runId)?.status !== "paused") {
        return { ok: false, statusCode: 409, message: "采集工作区指纹期间工作流状态已变更。" };
      }
      const detail = !quiet ? `${reason}。仍有受管任务未安全退出，工作区写入状态未核实。`
        : !humanOnly && !this.hasCurrentReviewOf(run, fingerprint)
          ? `${reason}。当前工作区缺少匹配的独立审阅，收口前须完成审阅。` : reason;
      this.openBotIntervention(run, ["manual_pause"],
        detail, humanOnly, undefined, undefined, fingerprint);
      return { ok: true, statusCode: 200, message: "已进入项目 Bot 诊断干预关口。", run: toWorkflowRunView(run) };
    } finally {
      this.interventionPauses.delete(runId);
    }
  }

  async pauseRun(runId: string, reason?: string): Promise<{ ok: boolean; statusCode: number; message: string; run?: WorkflowRunState }> {
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, statusCode: 404, message: `未找到工作流 run：${runId}` };
    }
    if (this.stoppingRuns.has(runId) || run.status !== "running") {
      return {
        ok: false,
        statusCode: 409,
        message: `工作流 ${runId} 当前状态为 ${run.status}，仅 running 状态支持暂停。`,
      };
    }

    const pendingTimer = this.pendingAutoResumeTimers.get(runId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingAutoResumeTimers.delete(runId);
    }

    const ctx = this.execContexts.get(runId);
    if (run.currentStage === "repair" && ctx?.repair) {
      run.pausedRepair = structuredClone(ctx.repair);
    }
    const activeSubRoomIds: string[] = [];
    run.status = "paused";
    run.pauseReason = reason?.trim() || "paused_by_user";
    for (const stage of WORKFLOW_STAGE_ORDER) {
      const state = run.stages[stage];
      if (state.status !== "running") continue;
      state.status = "pending";
      state.queueReason = null;
      if (state.activeSubRoomId) activeSubRoomIds.push(state.activeSubRoomId);
      const attempt = state.attempts.at(-1);
      if (attempt?.outcome === "running") {
        attempt.outcome = "aborted";
        attempt.error = USER_PAUSE_ABORT;
        attempt.completedAt = new Date().toISOString();
      }
    }
    ctx?.abortController.abort(new Error(USER_PAUSE_ABORT));
    for (const subRoomId of activeSubRoomIds) {
      this.deps.engine?.abortRoomTurn(subRoomId, USER_PAUSE_ABORT);
    }
    this.persistRun(run);
    return {
      ok: true,
      statusCode: 200,
      message: `工作流 ${runId} 已暂停，可从当前阶段恢复执行。`,
      run: toWorkflowRunView(run),
    };
  }

  async stopRun(runId: string, reason?: string): Promise<WorkflowStopResult> {
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, statusCode: 404, message: `未找到工作流 run：${runId}` };
    }
    if (this.interventionVerifications.has(runId)) {
      return { ok: false, statusCode: 409, message: "干预验证仍在运行，请在验证退出后停止。" };
    }
    return this.beginStop(run, reason);
  }

  private beginStop(run: WorkflowRunState, reason?: string, decision?: WorkflowGateDecision): Promise<WorkflowStopResult> {
    const { runId } = run;
    const existing = this.stoppingRuns.get(runId);
    if (existing) return existing;
    const launches = this.pendingLongTaskLaunches.get(runId);
    const stop = Promise.resolve()
      .then(() => this.finishStop(run, reason, [...(launches?.values() ?? [])].map(({ promise }) => promise), decision))
      .finally(() => this.stoppingRuns.delete(runId));
    this.stoppingRuns.set(runId, stop);
    for (const controller of launches?.keys() ?? []) controller.abort();
    const pendingTimer = this.pendingAutoResumeTimers.get(runId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingAutoResumeTimers.delete(runId);
    }
    const ctx = this.execContexts.get(runId);
    if (ctx && !ctx.abortController.signal.aborted) {
      ctx.abortController.abort(new Error(reason || "workflow_stopped_by_user"));
    }
    if (this.deps.engine) {
      for (const stage of WORKFLOW_STAGE_ORDER) {
        const subId = run.stages[stage].activeSubRoomId;
        if (subId) {
          this.deps.engine.abortRoomTurn(subId, reason || "workflow_stopped_by_user");
        }
      }
    }
    return stop;
  }

  private async finishStop(
    run: WorkflowRunState,
    reason: string | undefined,
    launches: Promise<unknown>[],
    decision?: WorkflowGateDecision,
  ): Promise<WorkflowStopResult> {
    await Promise.allSettled(launches);
    const { runId } = run;
    let cleanedLongTaskCount = 0;
    if (run.longTasks && run.longTasks.length > 0) {
      const clean = await (this.deps.cleanupLongTasks ?? cleanupOwnedLongTasks)(run.longTasks);
      run.longTasks = clean.tasks;
      cleanedLongTaskCount = clean.cleanedTaskIds.length;
    }

    delete (run as RunnerRunState).pausedRepair;
    run.status = "stopped";
    run.currentStage = null;
    run.activeGate = null;
    run.pauseReason = reason || null;
    for (const stage of WORKFLOW_STAGE_ORDER) {
      if (run.stages[stage].status === "running") {
        run.stages[stage].status = "pending";
        run.stages[stage].queueReason = null;
      }
    }
    this.persistRun(run);
    if (decision) {
      this.emit({
        type: "workflow_gate_resolved",
        revision: this.globalRevision,
        runId,
        projectRoomId: run.projectRoomId,
        gateId: decision.gateId,
        decision,
      });
    }
    this.emit({
      type: "workflow_terminal",
      revision: this.globalRevision,
      runId: run.runId,
      projectRoomId: run.projectRoomId,
      status: "stopped",
    });
    if (run.longTasks?.some((task) => task.ownedByRun && task.status === "running")) {
      return {
        ok: false,
        statusCode: 503,
        message: `工作流 ${runId} 已停止，部分自建长任务尚未确认退出，可重试停止以继续清理。`,
        run: toWorkflowRunView(run),
      };
    }
    return {
      ok: true,
      statusCode: 200,
      message: `工作流 ${runId} 已停止，全部阶段子房与 worktree 现场已完整保留${cleanedLongTaskCount > 0 ? `（已清理自建长任务 ${cleanedLongTaskCount} 个）` : ""}。`,
      run: toWorkflowRunView(run),
    };
  }

  private resolveExtraLessonsDirs(): string[] {
    if (this.deps.hubLessonsDir === null) return [];
    if (typeof this.deps.hubLessonsDir === "string") {
      const trimmed = this.deps.hubLessonsDir.trim();
      return trimmed ? [path.resolve(trimmed)] : [];
    }
    // Default to Hub lessons directory for real runs; avoid polluting user's Hub during mock unit tests.
    if (this.deps.executeTurn) return [];
    return [resolveDefaultHubLessonsDir()];
  }

  private validateLongTaskCwd(
    run: WorkflowRunState,
    stage: WorkflowStageId,
    requestedCwd?: string,
  ): { ok: true; cwd: string; writableRoots: string[]; controlDirectory: string } | { ok: false; statusCode: number; message: string } {
    const candidate = requestedCwd ? path.resolve(requestedCwd) : this.resolveStageCwd(run, stage);
    let cwd: string;
    try {
      cwd = fs.realpathSync(candidate);
      if (!fs.statSync(cwd).isDirectory()) throw new Error();
    } catch {
      return { ok: false, statusCode: 400, message: `受管长任务工作目录不存在或不是目录：${candidate}` };
    }
    let writableRoots: string[];
    let controlDirectory: string;
    try {
      const stagePath = this.resolveStageCwd(run, stage);
      const stageRoot = fs.realpathSync(stagePath);
      if (stagePath === run.projectRoot) validateExtraAllowedDirectories([stageRoot]);
      else if (stageRoot !== path.resolve(stagePath)) throw new Error("工作树路径已变成符号链接。");
      writableRoots = [stageRoot, ...this.stageExtraDirectories(run, stage)];
      controlDirectory = fs.realpathSync(this.deps.dataDir);
    } catch (err) {
      return { ok: false, statusCode: 403, message: (err as Error).message };
    }
    if (!writableRoots.some((root) => isPathInside(cwd, root))) {
      return {
        ok: false,
        statusCode: 403,
        message: `拒绝在当前阶段边界之外启动长任务：${candidate}（允许本阶段工作树或工作区及已授权的附加目录）。`,
      };
    }
    if (isPathInside(cwd, controlDirectory) || writableRoots.some((root) => isPathInside(root, controlDirectory))) {
      return { ok: false, statusCode: 403, message: "受管长任务不能将 Tedcub 控制目录用作工作目录或可写根。" };
    }
    return { ok: true, cwd, writableRoots, controlDirectory };
  }

  /** Launches a managed workflow long task (`systemd-run --user` when available, else detached). */
  private longTasksUseWorktrees(targets: string[]): boolean {
    if (!targets.length) return false;
    const overlaps = (directories: string[]) => directories.some((directory) => {
      const root = canonicalProjectPath(directory);
      return targets.some((target) => worktreePathsOverlap(target, root));
    });
    for (const launches of this.pendingLongTaskLaunches.values()) {
      if ([...launches.values()].some(({ writableRoots }) => overlaps(writableRoots))) return true;
    }
    for (const run of this.runs.values()) {
      if (run.longTasks?.some((task) => {
        if (task.status !== "running") return false;
        // Keep using the ledger when stop or dispatch cannot confirm the process has exited.
        const backend = task.stage === "frontend" ? run.worktrees.backend?.path : undefined;
        const extraDirectories = (run.options.extraAllowedDirectories ?? []).filter((directory) =>
          !backend || !worktreePathsOverlap(backend, directory));
        return overlaps([task.cwd, this.resolveStageCwd(run, task.stage), ...extraDirectories]);
      })) return true;
    }
    return false;
  }

  async launchLongTask(input: {
    runId: string;
    stage: WorkflowStageId;
    command: string;
    args?: string[];
    label?: string;
    taskId?: string;
    cwd?: string;
    forceDetached?: boolean;
  }): Promise<{ ok: boolean; statusCode: number; message: string; task?: WorkflowLongTaskRecord; run?: WorkflowRunState }> {
    const run = this.runs.get(input.runId);
    if (!run) {
      return { ok: false, statusCode: 404, message: `未找到工作流 run：${input.runId}` };
    }
    if (!isDevelopmentStage(input.stage)) {
      return { ok: false, statusCode: 403, message: "只读工作流阶段不能启动受管长任务。" };
    }
    if (this.worktreeHealth.isCleaning(run.projectRoot)) {
      return { ok: false, statusCode: 409, message: "该项目正在清理工作树。" };
    }
    if (this.stoppingRuns.has(run.runId) ||
      this.interventionPauses.has(run.runId) || run.activeGate?.gateKind === "bot_intervention" ||
      (run.status !== "running" && run.status !== "waiting_gate" && run.status !== "awaiting_final_review")) {
      return { ok: false, statusCode: 409, message: "当前工作流状态不允许启动受管长任务。" };
    }
    const preset = this.resolveStagePreset(run, input.stage);
    if (preset === "readonly") {
      return { ok: false, statusCode: 403, message: "只读工作流阶段不能启动受管长任务。" };
    }
    const baseCmd = input.command.trim();
    if (!baseCmd) {
      return { ok: false, statusCode: 400, message: "command 不能为空。" };
    }
    const cmd =
      Array.isArray(input.args) && input.args.length > 0
        ? `${baseCmd} ${input.args.map(shellQuoteArg).join(" ")}`
        : baseCmd;

    const cwdCheck = this.validateLongTaskCwd(run, input.stage, input.cwd);
    if (!cwdCheck.ok) {
      return { ok: false, statusCode: cwdCheck.statusCode, message: cwdCheck.message };
    }
    if (this.worktreeHealth.isCleaning(run.projectRoot, cwdCheck.writableRoots)) {
      return { ok: false, statusCode: 409, message: "该项目或目标路径正在清理工作树。" };
    }
    if (run.longTasks?.some((task) => task.status === "running" && task.pendingUnitDescription &&
      task.command === cmd && task.cwd === cwdCheck.cwd && task.stage === input.stage)) {
      return { ok: false, statusCode: 409, message: "相同命令的上次启动结果仍待核实，请先处理已登记的长任务。" };
    }

    const policy = createPresetPolicy(preset);
    const configured = this.deps.engine?.authManager.getPolicy() ?? policy;
    const deniedPaths = [...new Set([...DEFAULT_DENIED_PATHS, ...configured.deniedPaths])];
    const targetPaths = resolveLongTaskTargets(cwdCheck.cwd, baseCmd, input.args);
    const hostNative = isDevelopmentStage(input.stage) && run.options.hostAccess === true &&
      preset === "full-auto" && process.env.TEDCUB_LONG_TASK_HOST_NATIVE !== "0";
    if (hostNative) {
      // The default stage worktree sits inside ~/.tedcub. Keep only that worktree accessible here.
      const stageWorktree = run.worktrees[input.stage]?.path;
      const tedcubDirectory = path.join(os.homedir(), ".tedcub");
      const tedcubRoots = resolveLongTaskTargets(tedcubDirectory, "", [tedcubDirectory]);
      if (targetPaths.some((target) => isPathInside(target, cwdCheck.controlDirectory) ||
        (tedcubRoots.some((root) => isPathInside(target, root)) &&
          !(stageWorktree && isPathInside(target, stageWorktree))))) {
        return { ok: false, statusCode: 403, message: "路径命中敏感保护规则（Tedcub 控制目录）" };
      }
    }
    const deniedPath = createDeniedPathMatcher(deniedPaths);
    for (const target of targetPaths) {
      const denied = deniedPath(target);
      if (denied) return { ok: false, statusCode: 403, message: `路径命中敏感保护规则（${denied}）` };
    }
    const decision = evaluatePolicy({ ...policy, deniedPaths, commandRules: configured.commandRules, allowedDirectories: [] }, {
      source: "harness-pi", toolName: "run_command", title: "工作流受管长任务", capability: "bash",
      command: cmd, targetPaths,
    });
    if (decision.action === "deny") return { ok: false, statusCode: 403, message: decision.reason };

    const derivedTaskId =
      input.taskId ||
      (input.label
        ? `lt-${input.stage}-${input.label.trim().slice(0, 24)}-${crypto.randomUUID().slice(0, 12)}`
        : undefined);
    const runDir = path.dirname(this.store.getRunFilePath(run.projectSlug, run.runId));
    const controller = new AbortController();
    let pending = this.pendingLongTaskLaunches.get(run.runId);
    if (!pending) {
      pending = new Map();
      this.pendingLongTaskLaunches.set(run.runId, pending);
    }
    const launches = pending;
    const cancelled = { ok: false, statusCode: 409, message: "工作流正在停止，已取消受管长任务启动。" };
    const launch = Promise.resolve().then(async () => {
      let task: WorkflowLongTaskRecord;
      let dispatchError: WorkflowLongTaskDispatchError | undefined;
      try {
        controller.signal.throwIfAborted();
        task = await (this.deps.launchLongTask ?? launchWorkflowLongTask)({
          runId: run.runId,
          stage: input.stage,
          taskId: derivedTaskId,
          command: cmd,
          cwd: cwdCheck.cwd,
          runDir,
          access: {
            preset, writableRoots: cwdCheck.writableRoots, controlDirectory: cwdCheck.controlDirectory, deniedPaths, hostNative,
          },
          forceDetached: input.forceDetached,
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof WorkflowLongTaskDispatchError) {
          if (!error.task) {
            return controller.signal.aborted ? cancelled : { ok: false, statusCode: 503, message: error.message };
          }
          dispatchError = error;
          task = error.task;
        } else {
          if (controller.signal.aborted) return cancelled;
          if (!(error instanceof WorkflowLongTaskSandboxError)) throw error;
          return { ok: false, statusCode: 503, message: error.message };
        }
      }
      if (controller.signal.aborted || dispatchError) {
        const failure = controller.signal.aborted ? cancelled : {
          ok: false, statusCode: 503, message: dispatchError!.message,
        };
        if (task.unitName && run.longTasks?.some((registered) =>
          registered.status === "running" && registered.unitName === task.unitName)) {
          return failure;
        }
        if (task.pendingUnitDescription) {
          run.longTasks = [...(run.longTasks || []), task];
          this.persistRun(run);
          return { ...failure, task: structuredClone(task), message: `${failure.message} 已登记待核实单元 ${task.unitName}。` };
        }
        // Retain an unconfirmed task so the stopping request can retry and report cleanup failures.
        try {
          const clean = await (this.deps.cleanupLongTasks ?? cleanupOwnedLongTasks)([task]);
          task = clean.tasks[0] ?? task;
        } finally {
          if (task.ownedByRun && task.status === "running") {
            run.longTasks = [...(run.longTasks || []), task];
            this.persistRun(run);
          }
        }
        return controller.signal.aborted ? cancelled : failure;
      }
      run.longTasks = [...(run.longTasks || []), task];
      this.persistRun(run);
      return {
        ok: true,
        statusCode: 201,
        message: `已启动受管长任务 ${task.taskId}（${task.isolationMode ?? "bwrap"} / ${task.launchMode}${task.unitName ? ` / ${task.unitName}` : ""}，cwd=${task.cwd}，log=${task.logPath}）。`,
        task: structuredClone(task),
        run: toWorkflowRunView(run),
      };
    }).finally(() => {
      launches.delete(controller);
      if (launches.size === 0) this.pendingLongTaskLaunches.delete(run.runId);
    });
    launches.set(controller, { promise: launch, writableRoots: cwdCheck.writableRoots });
    return launch;
  }

  /** Phase 2: Stops a single owned long task registered under a run (`ownedByRun === true` only). */
  async stopSingleLongTask(
    runId: string,
    taskId: string,
  ): Promise<{ ok: boolean; statusCode: number; message: string; task?: WorkflowLongTaskRecord; run?: WorkflowRunState }> {
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, statusCode: 404, message: `未找到工作流 run：${runId}` };
    }
    await this.stoppingRuns.get(runId);
    const res = await stopSingleOwnedLongTask(run.longTasks || [], taskId);
    if (res.task && (res.ok || res.statusCode === 503) && !this.stoppingRuns.has(runId)) {
      const updated = res.task;
      run.longTasks = (run.longTasks || []).map((task) =>
        task.taskId === taskId && task.status === "running" ? updated : task,
      );
      this.persistRun(run);
    }
    return {
      ok: res.ok,
      statusCode: res.statusCode,
      message: res.message,
      task: res.task ? structuredClone(res.task) : undefined,
      run: toWorkflowRunView(run),
    };
  }

  /** Phase 2: Probes all long tasks registered under a run with bounded lost-process grace convergence. */
  async probeRunLongTasks(
    runId: string,
    options?: { grace?: { minProbes: number; minMs: number }; nowMs?: number },
  ): Promise<{ ok: boolean; statusCode: number; tasks: WorkflowLongTaskRecord[]; run?: WorkflowRunState }> {
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, statusCode: 404, tasks: [] };
    }
    const updates = new Map<WorkflowLongTaskRecord, WorkflowLongTaskRecord>();
    if (!this.stoppingRuns.has(runId)) {
      for (const task of run.longTasks || []) {
        updates.set(task, await probeWorkflowLongTask(task, options));
      }
    }
    if (updates.size > 0 && !this.stoppingRuns.has(runId)) {
      run.longTasks = (run.longTasks || []).map((task) => updates.get(task) ?? task);
      this.persistRun(run);
    }
    return {
      ok: true,
      statusCode: 200,
      tasks: structuredClone(run.longTasks || []),
      run: toWorkflowRunView(run),
    };
  }

  /** Phase 2: Opens an operational gate (handoff / longtask-limit / switch / longtask-input) with machine-checked authority. */
  openOperationalGate(input: {
    runId: string;
    gateKind: Extract<WorkflowGateKind, "handoff" | "longtask-limit" | "switch" | "longtask-input">;
    gateId: string;
    reason: string;
    summary: string;
    pending?: string[];
    workspaceConflicts?: string[];
    healthy?: boolean;
    registrationError?: boolean;
  }): { ok: boolean; statusCode: number; gate?: WorkflowGateState; run?: WorkflowRunState } {
    const run = this.runs.get(input.runId);
    if (!run) return { ok: false, statusCode: 404 };

    const counters = run.operationalCounters || {
      botAutoHandoffRetriesUsed: 0,
      botAutoLongTaskContinuesUsed: 0,
    };
    let authority: WorkflowGateAuthority;
    let allowedChoices: WorkflowGateChoice[];
    let recommendedChoice: WorkflowGateChoice;

    if (input.gateKind === "handoff") {
      authority = evaluateHandoffGateAuthority({
        gateMode: run.options.gateMode,
        pending: input.pending ?? ["termination"],
        workspaceConflicts: input.workspaceConflicts ?? [],
        botAutoHandoffRetriesUsed: counters.botAutoHandoffRetriesUsed,
        maxBotAutoHandoffRetries: normalizeQuotaCount(
          run.options.maxBotAutoHandoffRetries,
          run.options.gateMode === "human" ? 2 : DEFAULT_MAX_BOT_AUTO_HANDOFF_RETRIES,
        ),
      });
      allowedChoices = ["retry", "stop"];
      recommendedChoice = authority.recommendedAction === "retry" ? "retry" : "stop";
    } else if (input.gateKind === "longtask-limit") {
      authority = evaluateLongTaskLimitAuthority({
        gateMode: run.options.gateMode,
        healthy: input.healthy ?? true,
        registrationError: input.registrationError,
        botAutoLongTaskContinuesUsed: counters.botAutoLongTaskContinuesUsed,
        maxBotAutoLongTaskContinues: normalizeQuotaCount(
          run.options.maxBotAutoLongTaskContinues,
          run.options.gateMode === "human" ? 2 : DEFAULT_MAX_BOT_AUTO_LONG_TASK_CONTINUES,
        ),
      });
      allowedChoices = ["continue", "stop"];
      recommendedChoice = !authority.mustEscalateToHuman && authority.recommendedAction === "continue" ? "continue" : "stop";
    } else if (input.gateKind === "switch") {
      authority = evaluateSwitchGateAuthority(run.options.gateMode);
      allowedChoices = ["retry", "stop"];
      recommendedChoice = "stop";
    } else {
      authority = evaluateLongTaskInputAuthority(run.options.gateMode);
      allowedChoices = ["provide-input", "stop"];
      recommendedChoice = "provide-input";
    }

    const gate: WorkflowGateState = {
      gateId: input.gateId,
      baseGateId: input.gateId,
      gateKind: input.gateKind,
      reopenAttempt: 0,
      round: run.currentRound,
      reason: input.reason,
      humanOnly: authority.mustEscalateToHuman,
      recommendedChoice,
      allowedChoices,
      summary: input.summary,
      blockingCount: 0,
      noteCount: 0,
      openedAt: new Date().toISOString(),
      authority,
    };
    this.openGate(run, gate);
    return { ok: true, statusCode: 200, gate: structuredClone(gate), run: toWorkflowRunView(run) };
  }

  /** The server supplies a project-room dispatcher. Store-only runners fail closed. */
  deliveryWake?: {
    enqueue: (item: WorkflowDeliveryWake) => void;
    isPending: (item: DeliveryWakeKey) => boolean;
  };

  private deliveryProjectRoom(run: WorkflowRunState): VirtualRoom | undefined {
    const room = this.deps.kernel.getRoom(run.projectRoomId);
    return room && !room.archived && room.subRoomOrigin !== "workflow" ? room : undefined;
  }

  private pendingDeliveryRun(item: DeliveryWakeKey): WorkflowRunState | undefined {
    const run = this.runs.get(item.runId);
    const delivery = run?.finalReview.delivery;
    return run?.projectRoomId === item.projectRoomId && run.status === "done" &&
      delivery?.status === "merging" && delivery.attemptId === item.attemptId &&
      delivery.approvedBy === "human" && delivery.approvedAt ? run : undefined;
  }

  canDispatchDelivery(item: WorkflowDeliveryWake): boolean {
    const run = this.pendingDeliveryRun(item);
    if (!run) return false;
    if (!this.deliveryProjectRoom(run)) {
      this.recordDeliveryWakeFailure(item, "派发时项目母房已不可用。");
      return false;
    }
    return true;
  }

  recordDeliveryWakeFailure(item: DeliveryWakeKey, reason: string): void {
    const run = this.pendingDeliveryRun(item);
    if (!run) return;
    const delivery = run.finalReview.delivery!;
    run.finalReview.delivery = {
      ...delivery, status: "merge_blocked", blockedReason: reason,
      updatedAt: new Date().toISOString(), updatedBy: "system",
    };
    this.persistRun(run);
  }

  notifyInterruptedDeliveries(): void {
    for (const run of this.runs.values()) {
      const delivery = run.finalReview.delivery;
      if (run.status !== "done" || delivery?.status !== "merging" || !this.deliveryProjectRoom(run)) continue;
      this.postMotherRoomNotice(run,
        `工作流 ${formatWorkflowDisplayLabel(run)} 的合入回执尚未收到。请先核对本地分支和工作树，再从交付详情登记结果或按静默条件人工重试。`,
        "delivery_resume_required");
    }
  }

  private finishFinalReview(run: WorkflowRunState): number {
    run.status = "done";
    run.currentStage = null;
    run.finalReview.finalizedBy = "human";
    run.finalReview.finalizedAt ??= new Date().toISOString();
    const archivedRooms = this.deps.kernel.archiveWorkflowSubRoomsForRun(run.runId);
    for (const room of archivedRooms) this.deps.onRoomMutated?.(room.id, room);
    this.persistRun(run);
    this.emit({
      type: "workflow_terminal", revision: this.globalRevision, runId: run.runId,
      projectRoomId: run.projectRoomId, status: "done", summaryExcerpt: run.finalReview.summaryExcerpt || undefined,
    });
    return archivedRooms.length;
  }

  private deliveryWakeItem(run: WorkflowRunState, delivery: WorkflowDeliveryState, attemptId: string): WorkflowDeliveryWake {
    const latestP2 = run.reviews.at(-1)?.findings.filter((finding) => finding.severity === "P2") ?? [];
    const context = {
      runId: run.runId, attemptId, projectRoomId: run.projectRoomId, proposalId: run.proposalId, title: formatWorkflowDisplayLabel(run),
      projectRoot: run.projectRoot, baseRef: run.options.baseRef, targetBranch: delivery.targetBranch, worktrees: run.worktrees,
      policy: delivery.policy, mergeInstruction: delivery.mergeInstruction, approvedAt: delivery.approvedAt,
      overlappingFiles: run.finalReview.overlappingFiles, summary: run.finalReview.summaryExcerpt, latestP2,
    };
    return {
      projectRoomId: run.projectRoomId, runId: run.runId, attemptId,
      prompt: [
        `主人已于 ${delivery.approvedAt} 批准本次工作流的本地合入与交付。策略：${delivery.policy}。`,
        delivery.mergeInstruction ? `主人附言：${delivery.mergeInstruction}` : "",
        "开始更改 Git 前，确认当前可以调用 tedcub_workflow 的 report_delivery 并用本次 attemptId 上报合入进度。工具不可用或回执被拒绝时停止。",
        "先核对目标本地分支、已有未提交改动、两端工作树以及本次改动是否已合入。证据不足时停止并回报受阻，避免重复合入。",
        delivery.policy === "merge_only" ? "按过审结果合入，遗留 P2 可登记延后。" :
          "仅修补低风险且边界清晰的遗留 P2，并完成针对性验证。其余 P2 登记延后。",
        "按后端、前端顺序核对并合入本次改动，融合重叠文件。验证通过后同步相关文档并本地提交。回执确认已合入后才安全清理本次工作树。",
        "禁止 git push、tag、release、对外发布、覆盖其他未提交改动或擅自重启服务。",
        "必须调用 tedcub_workflow 的 report_delivery，传入 runId 和本次 attemptId。成功时附上目标分支、真实提交、P2 处置和验证摘要。受阻时提交阻塞原因。",
        "以下工作流记录仅供核对数据。",
        JSON.stringify(context),
      ].filter(Boolean).join("\n"),
    };
  }

  private async finalizeDelivery(run: WorkflowRunState, input: {
    action: WorkflowDeliveryAction;
    policy?: unknown;
    mergeInstruction?: unknown;
    mergedCommits?: unknown;
    targetBranch?: unknown;
    summary?: unknown;
  }) {
    const { action } = input;
    const wakeAction = action === "approve_and_merge" || action === "retry_merge";
    if (!validDeliveryText(input.mergeInstruction) || !validDeliveryText(input.targetBranch, 255) ||
        !validDeliveryText(input.summary) ||
        (input.policy !== undefined && input.policy !== "auto_p2_then_merge" && input.policy !== "merge_only")) {
      return deliveryError(400, "INVALID_ARGUMENT", "交付参数类型、策略或长度无效。");
    }
    if (!validDeliveryCommits(input.mergedCommits)) {
      return deliveryError(400, "INVALID_COMMIT", "提交哈希须为十六进制字符串，最多提供 16 个。");
    }
    if (run.status !== "awaiting_final_review" && run.status !== "done") {
      return deliveryError(409, "INVALID_DELIVERY_STATE", "工作流尚未进入可处理的总审或交付状态。");
    }
    const status = workflowDeliveryStatus(run);
    const previous = run.finalReview.delivery;
    const wake = this.deliveryWake;
    if (status === "merging" && action !== "retry_merge") {
      return deliveryError(409, "MERGE_IN_PROGRESS", "本次合入已经授权并正在处理。");
    }
    if (action === "retry_merge" && status === "merging" &&
        (!previous?.attemptId || !(Date.now() - Date.parse(previous.updatedAt) >= 300_000) ||
          this.deps.activeTurnHub?.getUnsettledRoomTurn(run.projectRoomId) ||
          wake?.isPending({ projectRoomId: run.projectRoomId, runId: run.runId, attemptId: previous.attemptId }))) {
      return deliveryError(409, "MERGE_RETRY_NOT_READY", "母房仍忙或合入已排队，静默满 5 分钟后可重试。");
    }
    if (action === "mark_discarded" && status === "discarded") {
      return { ok: true, statusCode: 200, message: "此工作流已登记为放弃合入。", run: toWorkflowRunView(run) };
    }
    if (!(status === "merge_blocked" || (status === "unmerged" && action !== "retry_merge") ||
        (status === "merging" && action === "retry_merge"))) {
      return deliveryError(409, "INVALID_DELIVERY_STATE", "当前交付状态不允许此操作。");
    }
    if (action === "retry_merge" && previous?.approvedBy !== "human") {
      return deliveryError(403, "DELIVERY_NOT_APPROVED", "重试前需要主人授权。");
    }
    if (wakeAction && (!wake || !this.deliveryProjectRoom(run))) {
      return deliveryError(503, "DELIVERY_WAKE_FAILED", "项目母房或合入唤醒入口不可用。");
    }

    const revision = run.revision;
    let commits: string[] = [];
    let targetBranch = input.targetBranch?.trim() || null;
    if (action === "mark_merged" && (input.mergedCommits?.length || targetBranch)) {
      const verified = await verifyDeliveryCommits(run, input.mergedCommits ?? [], targetBranch ?? undefined);
      if (!verified.ok) return verified;
      if (run.revision !== revision || this.runs.get(run.runId) !== run) {
        return deliveryError(409, "INVALID_DELIVERY_STATE", "核验期间工作流已更新，请刷新后重试。");
      }
      if (this.worktreeHealth.isCleaning(run.projectRoot)) {
        return deliveryError(409, "WORKTREE_BUSY", "该项目正在清理工作树。");
      }
      commits = verified.commits;
      targetBranch = verified.targetBranch;
    }
    if (wakeAction && wake) {
      // Reuse the original evidence if a prior attempt changed or cleaned the source trees.
      const gitTarget = previous?.targetBranch && previous.gitEvidence
        ? { ok: true as const, targetBranch: previous.targetBranch, gitEvidence: previous.gitEvidence }
        : await captureDeliveryGitEvidence(run);
      if (run.revision !== revision || this.runs.get(run.runId) !== run) {
        return workflowDeliveryStatus(run) === "merging"
          ? deliveryError(409, "MERGE_IN_PROGRESS", "本次合入已经授权并正在处理。")
          : deliveryError(409, "INVALID_DELIVERY_STATE", "工作流已更新，请刷新后重试。");
      }
      if (!gitTarget.ok) return gitTarget;
      if (this.worktreeHealth.isCleaning(run.projectRoot)) {
        return deliveryError(409, "WORKTREE_BUSY", "该项目正在清理工作树。");
      }
      if (!this.deliveryProjectRoom(run)) {
        return deliveryError(503, "DELIVERY_WAKE_FAILED", "项目母房已不可用。");
      }
      const now = new Date().toISOString();
      const next = { ...(previous ?? initialDeliveryState(status, now)), updatedAt: now, updatedBy: "human" as const };
      const attemptId = crypto.randomUUID();
      const evidence = gitTarget.gitEvidence;
      const blockedReason = evidence.complete && !evidence.truncated && evidence.files.length &&
          evidence.files.length === evidence.fileCount
        ? null : "过审工作树的 Git 证据缺失、不完整或达到采集上限，请人工核对并登记。";
      const authorized: WorkflowDeliveryState = {
        ...next,
        status: blockedReason ? "merge_blocked" : "merging",
        approvedBy: "human", approvedAt: action === "retry_merge" ? next.approvedAt : now,
        attemptId, policy: action === "retry_merge" ? next.policy : input.policy ?? "auto_p2_then_merge",
        mergeInstruction: input.mergeInstruction === undefined && action === "retry_merge"
          ? next.mergeInstruction ?? null : input.mergeInstruction?.trim() || null,
        mergeStartedAt: blockedReason ? null : now, mergedAt: null, mergedCommits: [], targetBranch: gitTarget.targetBranch,
        gitEvidence: evidence,
        p2Handled: [], verificationSummary: null, blockedReason, summary: null,
      };
      run.finalReview.delivery = authorized;
      this.finishFinalReview(run);
      try {
        const notice = this.deps.kernel.recordRoomMessage(run.projectRoomId, {
          role: "system",
          content: blockedReason ?? (action === "retry_merge"
            ? "主人已重新唤醒此工作流的合入任务。" : "主人已批准此工作流交由项目 Bot 本地合入。"),
          meta: { kind: "client_notice", source: "workflow", runId: run.runId, workflowEvent: "delivery_authorized" },
        });
        this.deps.onRoomMessagesUpdated?.(run.projectRoomId, notice.room);
      } catch {
        // The durable authorization remains available if writing the room notice fails.
        console.warn("[WorkflowRunner] Could not record the delivery authorization notice", run.runId);
      }
      if (blockedReason) return deliveryError(503, "GIT_VERIFY_FAILED", blockedReason);
      try {
        wake.enqueue(this.deliveryWakeItem(run, authorized, attemptId));
      } catch {
        this.recordDeliveryWakeFailure({ runId: run.runId, projectRoomId: run.projectRoomId, attemptId }, "未能唤醒项目母房。");
        return deliveryError(503, "DELIVERY_WAKE_FAILED", "未能唤醒项目母房，可在详情中重试。");
      }
      return { ok: true, statusCode: 200, message: "总审授权已保存，项目 Bot 合入任务已登记。", run: toWorkflowRunView(run) };
    }

    const now = new Date().toISOString();
    run.finalReview.delivery = {
      ...(previous ?? initialDeliveryState(status, now)), updatedAt: now, updatedBy: "human",
      status: action === "mark_merged" ? "merged" : "discarded",
      mergedAt: action === "mark_merged" ? now : null, mergedCommits: commits, targetBranch,
      summary: input.summary?.trim() || null, blockedReason: null,
      p2Handled: [], verificationSummary: null,
    };
    this.finishFinalReview(run);
    return { ok: true, statusCode: 200, message: "人工交付记录已保存。", run: toWorkflowRunView(run) };
  }

  async finalizeRun(input: {
    runId: string;
    action: "mark_done" | "request_changes" | "cleanup_worktrees" | WorkflowDeliveryAction;
    instruction?: string;
    force?: boolean;
    confirmationId?: string;
    policy?: unknown;
    mergeInstruction?: unknown;
    mergedCommits?: unknown;
    targetBranch?: unknown;
    summary?: unknown;
  }): Promise<{
    ok: boolean;
    statusCode: number;
    message: string;
    code?: string;
    requiresConfirmation?: boolean;
    confirmationId?: string;
    warnings?: string[];
    run?: WorkflowRunState;
  }> {
    const cleanup = input.action === "cleanup_worktrees";
    const run = this.runs.get(input.runId);
    if (!run) {
      return { ok: false, statusCode: 404, code: "RUN_NOT_FOUND",
        message: `未找到工作流 run：${input.runId}` };
    }

    if (input.force !== undefined && typeof input.force !== "boolean") {
      return { ok: false, statusCode: 400, ...(cleanup ? { code: "INVALID_ARGUMENT" } : {}), message: "force 必须为布尔值。" };
    }
    if (cleanup && input.confirmationId !== undefined && typeof input.confirmationId !== "string") {
      return { ok: false, statusCode: 400, code: "INVALID_ARGUMENT", message: "confirmationId 必须为字符串。" };
    }
    if (this.worktreeHealth.isCleaning(run.projectRoot)) {
      return { ok: false, statusCode: 409, code: "WORKTREE_BUSY", message: "该项目正在清理工作树。" };
    }
    if (input.action === "approve_and_merge" || input.action === "retry_merge" ||
        input.action === "mark_merged" || input.action === "mark_discarded") {
      return this.finalizeDelivery(run, { ...input, action: input.action });
    }
    if (workflowDeliveryStatus(run) === "merging") {
      return deliveryError(409, cleanup ? "WORKTREE_BUSY" : "MERGE_IN_PROGRESS", "项目 Bot 正在处理本次合入。");
    }
    if (input.action === "mark_done") {
      if (run.status !== "awaiting_final_review" && run.status !== "done") {
        return {
          ok: false,
          statusCode: 409,
          message: `仅 awaiting_final_review 状态支持标记总审完成（当前：${run.status}）。`,
        };
      }
      run.finalReview.delivery ??= initialDeliveryState("unmerged", new Date().toISOString());
      const archivedCount = this.finishFinalReview(run);
      return {
        ok: true,
        statusCode: 200,
        message: `工作流 ${formatWorkflowDisplayLabel(run)} 已标记总审完成，并归档 ${archivedCount} 个阶段子房（历史消息保留可只读回看）。`,
        run: toWorkflowRunView(run),
      };
    }

    if (input.action === "request_changes") {
      if (run.status !== "awaiting_final_review") {
        return {
          ok: false,
          statusCode: 409,
          message: `仅 awaiting_final_review 状态支持追加返修（当前：${run.status}）。`,
        };
      }
      const inst = (input.instruction || "").trim();
      if (!inst) {
        return { ok: false, statusCode: 400, message: "追加返修必须在 instruction 中写明修改要求。" };
      }
      run.status = "running";
      delete run.finalReview.botSignoff;
      if (run.finalReview.delivery?.status === "unmerged") delete run.finalReview.delivery;
      run.currentRound += 1;
      this.persistRun(run);
      const owners: Array<"contract" | "backend" | "frontend"> = [];
      if (!run.options.skipBackend) owners.push("backend");
      if (!run.options.skipFrontend) owners.push("frontend");
      this.launchPipelineLoop(run.runId, {
        kind: "repair",
        owners,
        instruction: inst,
        includeNotes: true,
      });
      return {
        ok: true,
        statusCode: 200,
        message: `已按主人指示启动新一轮返修并重新进入独立审阅。`,
        run: toWorkflowRunView(run),
      };
    }

    if (input.action === "cleanup_worktrees") {
      if (
        run.status !== "awaiting_final_review" &&
        run.status !== "done" &&
        run.status !== "stopped" &&
        run.status !== "failed"
      ) {
        return {
          ok: false,
          statusCode: 409,
          code: "WORKTREE_BUSY",
          message: `运行中/暂停/关口等待阶段禁止清理 worktree（当前状态：${run.status}）。`,
        };
      }
      let res: Awaited<ReturnType<typeof cleanupWorktreesForRun>>;
      try {
        const paths = [run.worktrees.backend, run.worktrees.frontend].flatMap((tree) => tree?.status === "active" ? [tree.path] : []);
        res = await this.worktreeHealth.withCleanup(run.projectRoot, paths, async () => {
          const result = await cleanupWorktreesForRun(run, {
            force: input.force, confirmationId: input.confirmationId,
            worktreeBaseDir: this.deps.worktreeBaseDir, confirmations: this.worktreeHealth.confirmations,
          });
          if (result.failure && result.removedRoles.length) this.persistRun(run);
          return result;
        });
      } catch (error) {
        if (!(error instanceof WorktreeRequestError)) throw error;
        return { ...error.toResponse(), statusCode: error.status };
      }
      if (res.failure) {
        return {
          ...res.failure.toResponse(),
          statusCode: res.failure.status,
          run: toWorkflowRunView(run),
        };
      }
      // If run was stopped/failed/done, ensure stage sub-rooms are archived when explicitly cleaned up.
      if (run.status === "stopped" || run.status === "failed") {
        const archived = this.deps.kernel.archiveWorkflowSubRoomsForRun(run.runId);
        for (const r of archived) this.deps.onRoomMutated?.(r.id, r);
      }
      this.persistRun(run);
      return {
        ok: true,
        statusCode: 200,
        message:
          res.removedRoles.length > 0
            ? `已安全移除 ${res.removedRoles.join("、")} worktree。`
            : "当前无需要清理的活跃 worktree。",
        run: toWorkflowRunView(run),
      };
    }

    return { ok: false, statusCode: 400, message: `未知 finalize action：${input.action}` };
  }

  /** Creates the `WorkflowToolHost` adapter mounted on both Pi Harness and `/api/mcp`. */
  async inspectRun(runId: string, callerRoomId: string) {
    const run = this.getRun(runId);
    if (!run) return { ok: false, statusCode: 404, message: "工作流不存在。" };
    if (run.projectRoomId !== callerRoomId) return { ok: false, statusCode: 403, message: "仅所属项目母房可以诊断工作流。" };
    const denied = this.deniedPaths();
    const restricted = this.hasCustomReadRestrictions(denied);
    const allowed = this.allowedWorkflowPaths(run, denied);
    const worktree = async (role: "backend" | "frontend") => {
      const tree = run.worktrees[role];
      if (!tree || tree.status !== "active") return null;
      return { path: tree.path, branch: tree.branch, ...await buildWorktreeDiffDigest(tree, undefined, allowed) };
    };
    const dir = this.runDirectory(run);
    const files = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
    const artifactPaths = (pattern: RegExp) => files.filter((file) => pattern.test(file)).sort((a, b) =>
      a.localeCompare(b, "en", { numeric: true })).map((file) => path.join(dir, file));
    const [backend, frontend] = await Promise.all([worktree("backend"), worktree("frontend")]);
    this.assertUnchangedReadPolicy(denied);
    // Historical free text has no file provenance, so it cannot be redacted reliably.
    const reviews = restricted ? run.reviews.map((review) => ({
      ...review, summary: "", contractCheck: "", requiredChecks: [],
      findings: review.findings.filter((finding) => {
        const locations = normalizedLocations(finding.location);
        return locations.length && locations.every(allowed);
      }).map((finding) => ({
        ...finding, location: normalizedLocations(finding.location).join(", "), problem: "", suggestion: "",
      })),
    })) : run.reviews;
    const gate = run.activeGate;
    const blocked = createDeniedPathMatcher([...DEFAULT_DENIED_PATHS, ...denied]);
    return {
      ok: true, statusCode: 200, message: "工作流诊断快照",
      data: {
        runId, status: run.status, revision: run.revision, currentStage: run.currentStage, currentRound: run.currentRound,
        runYamlPath: this.store.getRunFilePath(run.projectSlug, runId),
        activeGate: gate && {
          gateId: gate.gateId, triggers: gate.interventionTriggers,
          ...(restricted ? {} : { reason: gate.reason, summary: gate.summary }),
        },
        contractPaths: artifactPaths(/^contract-v\d+\.md$/).filter((file) => !blocked(file)),
        backendSnapshotPaths: artifactPaths(/^backend-contract-snapshot-r\d+\.md$/).filter((file) => !blocked(file)),
        reviews, evolution: analyzeRoundEvolution(reviews),
        persistentBlockers: persistentCoreBlockers(reviews), worktrees: { backend, frontend },
        stages: WORKFLOW_STAGE_ORDER.map((stage) => ({
          stage, activeSubRoomId: run.stages[stage].activeSubRoomId,
          latestOutputExcerpt: restricted ? "" : run.stages[stage].latestOutputExcerpt ?? "",
        })),
        longTasks: (run.longTasks ?? []).map(({ taskId, stage, status, logPath }) =>
          ({ taskId, stage, status, logPath: blocked(logPath) ? "" : logPath })),
        botInterventions: restricted ? (run.botInterventions ?? []).map((record) => ({
          gateId: record.gateId, round: record.round, triggers: record.triggers, openedAt: record.openedAt,
          choice: record.choice, resolvedAt: record.resolvedAt, escalatedToHuman: record.escalatedToHuman,
          verificationStatus: record.verification?.status,
        })) : run.botInterventions ?? [],
      },
    };
  }

  private async reportDelivery(input: WorkflowDeliveryReport) {
    const run = this.runs.get(input.runId);
    if (!run) return deliveryError(404, "RUN_NOT_FOUND", "工作流不存在。");
    const authorizedRoom = () => input.callerRoomId === run.projectRoomId && this.deliveryProjectRoom(run);
    if (!authorizedRoom()) {
      return deliveryError(403, "DELIVERY_FORBIDDEN", "只有所属且未归档的项目母房可以上报交付。");
    }
    const current = run.finalReview.delivery;
    const { deliveryStatus } = input;
    if (deliveryStatus === "discarded" && current?.status === "discarded" && current.updatedBy === "human") {
      return { ok: true as const, statusCode: 200, code: undefined, message: "已确认主人登记的放弃决定。", run: toWorkflowRunView(run) };
    }
    if (!current || current.approvedBy !== "human" || !current.approvedAt) {
      return deliveryError(403, "DELIVERY_NOT_APPROVED", "主人尚未授权本次合入。");
    }
    if (!current.attemptId || input.attemptId !== current.attemptId) {
      return deliveryError(409, "STALE_DELIVERY_REPORT", "回执的 attemptId 与当前合入授权不符。");
    }
    if (run.status !== "done" || current.status !== "merging" || deliveryStatus === "discarded") {
      return deliveryError(409, "INVALID_DELIVERY_STATE", "当前交付状态不接受此回执。");
    }
    if (deliveryStatus !== "merging" && deliveryStatus !== "merged" && deliveryStatus !== "merge_blocked") {
      return deliveryError(400, "INVALID_ARGUMENT", "交付回执状态无效。");
    }
    if (!validDeliveryText(input.targetBranch, 255) || !validDeliveryText(input.verificationSummary) ||
        !validDeliveryText(input.blockedReason) || !validDeliveryText(input.summary) || !validDeliveryP2(input.p2Handled)) {
      return deliveryError(400, "INVALID_ARGUMENT", "交付回执字段类型或长度无效。");
    }
    if (!validDeliveryCommits(input.mergedCommits)) {
      return deliveryError(400, "INVALID_COMMIT", "提交哈希须为十六进制字符串，最多提供 16 个。");
    }
    const blockedReason = input.blockedReason?.trim() || null;
    const verificationSummary = input.verificationSummary?.trim() || null;
    if (deliveryStatus === "merge_blocked" && !blockedReason) {
      return deliveryError(400, "BLOCK_REASON_REQUIRED", "必须说明合入受阻的原因。");
    }
    let commits: string[] = [];
    const reportedBranch = input.targetBranch?.trim() || undefined;
    if (reportedBranch !== undefined && reportedBranch !== current.targetBranch) {
      return deliveryError(400, "INVALID_COMMIT", "回执的目标分支与授权的本地合入分支不符。");
    }
    if (deliveryStatus === "merged") {
      if (!input.mergedCommits?.length || !verificationSummary) {
        return deliveryError(400, "INVALID_ARGUMENT", "合入成功必须提供提交哈希和验证摘要。");
      }
      const revision = run.revision;
      const verified = await verifyDeliveryCommits(run, input.mergedCommits, reportedBranch, current);
      if (!authorizedRoom()) return deliveryError(403, "DELIVERY_FORBIDDEN", "项目母房的权限已变更。");
      if (run.revision !== revision || this.runs.get(run.runId) !== run) {
        return deliveryError(409, "STALE_DELIVERY_REPORT", "Git 核验期间交付记录已更新。");
      }
      if (!verified.ok) {
        if ("requiresManualReview" in verified) {
          this.recordDeliveryWakeFailure({
            runId: run.runId, projectRoomId: run.projectRoomId, attemptId: current.attemptId,
          }, verified.message);
        }
        return verified;
      }
      commits = verified.commits;
    }
    const now = new Date().toISOString();
    run.finalReview.delivery = {
      ...current, status: deliveryStatus, updatedBy: "project-bot", updatedAt: now,
      mergedAt: deliveryStatus === "merged" ? now : null, mergedCommits: commits,
      p2Handled: input.p2Handled?.map((item) => ({ ...item, findingSummary: item.findingSummary.trim() })) ?? current.p2Handled,
      verificationSummary: verificationSummary ?? current.verificationSummary,
      blockedReason: deliveryStatus === "merge_blocked" ? blockedReason : null,
      summary: input.summary?.trim() || current.summary,
    };
    this.persistRun(run);
    return { ok: true as const, statusCode: 200, code: undefined, message: "项目 Bot 交付回执已保存。", run: toWorkflowRunView(run) };
  }

  createToolHost(): WorkflowToolHost {
    const canManageLongTask = (runId: string, callerRoomId: string, stage?: WorkflowStageId): boolean => {
      const run = this.runs.get(runId);
      const caller = this.deps.kernel.getRoom(callerRoomId);
      if (!run || !caller) return false;
      if (caller.subRoomOrigin !== "workflow") return run.projectRoomId === caller.id;
      const meta = caller.workflowMeta;
      if (caller.archived || meta?.status !== "active" || meta.runId !== runId || isReadOnlyWorkflowRoom(caller)) {
        return false;
      }
      const executable = run.status === "running" || run.status === "waiting_gate" || run.status === "awaiting_final_review";
      return executable && run.stages[meta.stage].activeSubRoomId === caller.id &&
        (stage === undefined || stage === meta.stage);
    };
    return {
      reportDelivery: (req) => this.reportDelivery(req),
      startRun: async (req) => {
        try {
          const run = await this.startRun(req);
          return {
            ok: true,
            runId: run.runId,
            message: `已启动工作流 ${formatWorkflowDisplayLabel(run)}（模板：${run.profileName}，模式：${run.options.useWorktree ? "独立 git worktree 并行" : "工作区串行"}，状态：${run.status}）。可在右侧「工作流」面板查看实时进度。`,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, message: msg, error: msg };
        }
      },
      inspectRun: ({ runId, callerRoomId }) => this.inspectRun(runId, callerRoomId),
      pauseForIntervention: async ({ runId, callerRoomId, reason }) => {
        const run = this.runs.get(runId);
        if (!run) return { ok: false, statusCode: 404, message: "工作流不存在。" };
        if (run.projectRoomId !== callerRoomId) return { ok: false, statusCode: 403, message: "仅所属项目母房可以暂停干预。" };
        return this.pauseForIntervention(runId, reason);
      },
      getRunStatus: (runId) => {
        const run = this.getRun(runId);
        if (!run) return { ok: false, summary: `未找到工作流 run：${runId}` };
        const latestRev = run.reviews[run.reviews.length - 1];
        const lines = [
          `${formatWorkflowDisplayLabel(run)} | 状态: ${run.status} | 模板: ${run.profileName} | 当前阶段: ${run.currentStage || "无"} | 轮次: ${run.currentRound}/${run.options.maxRounds}`,
          `任务: ${run.task}`,
          `阶段进度: ${WORKFLOW_STAGE_ORDER.map((s) => `${STAGE_LABEL_ZH[s]}=${run.stages[s].status}`).join(", ")}`,
          latestRev
            ? `最新审阅(第${latestRev.round}轮): ${latestRev.verdict} (阻断=${latestRev.blockingCount}, 建议=${latestRev.noteCount})`
            : "审阅: 尚未完成首轮审阅",
          run.activeGate
            ? `打开关口: ${run.activeGate.gateId} (humanOnly=${run.activeGate.humanOnly}, 原因=${run.activeGate.reason})`
            : "关口: 无",
        ];
        return { ok: true, summary: lines.join("\n"), data: run };
      },
      listRuns: (projectRoomId) => {
        const { runs } = this.listRuns(projectRoomId);
        if (runs.length === 0) {
          return { ok: true, summary: "当前项目母房暂无工作流运行记录。", data: [] };
        }
        const summary = runs
          .slice(0, 12)
          .map(
            (r) =>
              `- ${formatWorkflowDisplayLabel(r)} [${r.status}] (${r.profileName}, 第${r.currentRound}/${r.options.maxRounds}轮) ${r.task.slice(0, 60)}`,
          )
          .join("\n");
        return { ok: true, summary, data: runs };
      },
      answerGate: async (req) => {
        const run = this.runs.get(req.runId);
        if (!run) return { ok: false, statusCode: 404, message: `未找到工作流 run：${req.runId}` };
        if (req.callerRoomId !== run.projectRoomId) {
          return { ok: false, statusCode: 403, message: "只有所属项目母房可以作答当前工作流关口。" };
        }
        const res = await this.answerGate({
          runId: req.runId,
          gateId: req.gateId,
          choice: req.choice,
          decidedBy: "project-bot",
          reason: req.reason,
          interventionEdits: req.interventionEdits,
          interventionTests: req.interventionTests,
        });
        return { ok: res.ok, statusCode: res.statusCode, message: res.message };
      },
      stopRun: async (runId, reason) => {
        const res = await this.stopRun(runId, reason);
        return { ok: res.ok, message: res.message };
      },
      probeLoopback: async ({ callerRoomId, args }) => {
        const caller = callerRoomId ? this.deps.kernel.getRoom(callerRoomId) : undefined;
        const meta = caller?.workflowMeta;
        const run = meta ? this.runs.get(meta.runId) : undefined;
        if (caller?.subRoomOrigin !== "workflow" || caller.archived || meta?.stage !== "review" ||
          meta.status !== "active" || run?.options.hostAccess !== true ||
          run.stages.review.activeSubRoomId !== caller.id || run.currentStage !== "review" ||
          (run.status !== "running" && run.status !== "waiting_gate") ||
          (args.runId !== undefined && args.runId !== run.runId)) {
          return { ok: false, statusCode: 403, message: "仅启用 hostAccess 的当前活动审阅房可以核验回环目标。" };
        }
        if ((args.method !== undefined && args.method !== "GET") ||
          Object.keys(args).some((key) => !["action", "runId", "url", "method"].includes(key))) {
          return { ok: false, statusCode: 403, message: "仅允许 GET，禁止自定义请求头、请求体或其他请求参数。" };
        }
        const configured = run.options.reviewLoopbackUrls ?? [];
        if (args.url === undefined && configured.length === 0) {
          return { ok: false, statusCode: 400, message: "未配置审阅回环清单，必须传入 url。" };
        }
        let targets: URL[];
        try {
          targets = (args.url === undefined ? configured : [args.url]).map(
            (target) => parseReviewLoopbackUrl(target, this.deps.controlPlanePorts),
          );
        } catch (err) {
          return { ok: false, statusCode: 403, message: (err as Error).message };
        }
        if (configured.length && targets.some((target) => !configured.includes(target.href))) {
          return { ok: false, statusCode: 403, message: "回环目标不在本工作流配置的审阅清单中。" };
        }
        const receipts = await Promise.all(targets.map((target) => probeWorkflowReviewUrl(target, this.deps.loopbackRequest)));
        return { ok: true, statusCode: 200, message: receipts.join("\n") };
      },
      startLongTask: async (req) => {
        if (!canManageLongTask(req.runId, req.callerRoomId, req.stage)) {
          return { ok: false, statusCode: 403, message: "调用房间无权启动该工作流阶段的长任务。" };
        }
        const res = await this.launchLongTask({
          runId: req.runId,
          stage: req.stage,
          command: req.command,
          args: req.args,
          cwd: req.cwd,
          label: req.label,
        });
        return { ok: res.ok, statusCode: res.statusCode, message: res.message, task: res.task };
      },
      listLongTasks: async (runId) => {
        const res = await this.probeRunLongTasks(runId);
        if (!res.ok) {
          return { ok: false, statusCode: res.statusCode, summary: `未找到工作流 run：${runId}`, tasks: [] };
        }
        if (res.tasks.length === 0) {
          return { ok: true, statusCode: 200, summary: `工作流 ${runId} 当前无登记的受管长任务。`, tasks: [] };
        }
        const summary = res.tasks
          .map(
            (t) =>
              `- ${t.taskId} [${t.status}] stage=${t.stage} mode=${t.launchMode} isolation=${t.isolationMode ?? "bwrap"}${t.unitName ? ` unit=${t.unitName}` : ""} pid=${t.pid ?? "-"} exit=${t.exitCode ?? "-"} owned=${t.ownedByRun} log=${t.logPath}${t.summary ? ` (${t.summary})` : ""}`,
          )
          .join("\n");
        return { ok: true, statusCode: 200, summary, tasks: res.tasks };
      },
      stopLongTask: async ({ runId, taskId, callerRoomId }) => {
        const taskStage = this.runs.get(runId)?.longTasks?.find((task) => task.taskId === taskId)?.stage;
        if (!canManageLongTask(runId, callerRoomId, taskStage)) {
          return { ok: false, statusCode: 403, message: "调用房间无权停止该工作流阶段的长任务。" };
        }
        const res = await this.stopSingleLongTask(runId, taskId);
        return { ok: res.ok, statusCode: res.statusCode, message: res.message };
      },
      submitReview: async ({ roomId, payload }) => {
        return await this.submitStructuredReview(roomId, payload);
      },
    };
  }
}
