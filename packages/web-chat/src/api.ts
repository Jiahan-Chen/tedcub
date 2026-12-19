import {
  ALL_PERSONA_AVATARS,
  buildPixelAvatarUri,
  createRandomPixelAvatar,
  EMOJI_AVATAR_CATEGORIES,
  GROUP_ICON_PRESETS,
  isPixelAvatar,
  parsePixelAvatar,
  PIXEL_BG_PALETTES,
  UNKNOWN_PERSONA_AVATAR,
  type PixelAvatarTraits,
} from "@chat-sop/sop-kernel/avatars";
import {
  isHiddenChildSubRoom,
  isWorkflowSubRoom,
  WORKFLOW_STAGE_MARKER,
  type FindingCategory,
  type FindingOwner,
  type FindingSeverity,
  type ReviewVerdict,
  type SubRoomOrigin,
  type ThinkingEffort,
  type WorkflowGateAuthority,
  type WorkflowGateChoice,
  type WorkflowGateDecidedBy,
  type WorkflowGateDecision,
  type WorkflowGateKind,
  type WorkflowGateState,
  type WorkflowLongTaskRecord,
  type WorkflowModelCandidate,
  type WorkflowOperationalCounters,
  type WorkflowProfileConfig,
  type WorkflowProfilesFile,
  type WorkflowReviewFinding,
  type WorkflowReviewOutput,
  type WorkflowReviewRecord,
  type WorkflowRunOptions,
  type WorkflowRunState,
  type WorkflowRunStatus,
  type WorkflowStageAttempt,
  type WorkflowStageId,
  type WorkflowStageRuntimeState,
  type WorkflowStageStatus,
  type WorkflowStreamEvent,
  type WorkflowSubRoomMeta,
} from "@chat-sop/sop-kernel/types";
import type {
  WorkflowDeliveryP2Item,
  WorkflowDeliveryPolicy,
  WorkflowDeliveryState,
  WorkflowDeliveryStatus,
  WorkflowDeliveryUpdatedEventCompat,
} from "./utils/workflow-overview-model";
import type {
  ChatArchiveStats,
  ChatAttachment,
  ChatDatasetRecord,
  ChatMessage,
  ContextStrategyConfig,
  ConversationSummaryBaton,
  ExecutionStep,
  GroupOriginContext,
  GroupOriginExcerpt,
  LogicalAsset,
  ModelTokenOverride,
  Persona,
  RewindFileActionResult,
  RewindFilePreviewItem,
  RewindMode,
  RewindPreviewResult,
  RewindResult,
  RolloverEvent,
  RoomAuthAction,
  RoomAuthCapability,
  RoomAuthPreset,
  RoomAuthState,
  RoomSquadState,
  ScheduledTask,
  ScheduledTaskKind,
  ScheduledTaskMode,
  ScheduledTaskPurpose,
  ScheduledTaskSelfCheckMeta,
  ScheduledTaskStatus,
  SegmentBookmark,
  SopActivationSummary,
  SopBackpropResult,
  SopGraphValidationResult,
  SopHubSnapshot,
  SopUpstreamUpdateCheck,
  SquadDelegateSpec,
  SquadDispatchRunRecord,
  SquadLiveFlowSnapshot,
  SquadPlanSpec,
  SquadRemoveSpec,
  SquadTaskNode,
  SquadTaskNodeStatus,
  InteractivePromptPayload,
  InteractiveQuestion,
  InteractiveQuestionKind,
  InteractiveQuestionOption,
  TaskPlanStep,
  TaskPlanStepStatus,
  ToolErrorLogEntry,
  TrailEntry,
  TrailSign,
  TurnTrace,
  UndoRewindResult,
  UpstreamCoreStatus,
  VirtualRoom as SopVirtualRoom,
} from "@chat-sop/sop-kernel";
import type {
  ApprovalDecision,
  AuthAuditEntry,
  CreatedEmployeePresetPolicy,
  HarnessAuthPolicy,
  ManagerDispatchMode,
  PendingApprovalRequest,
  PermissionProfilePreset,
  WorkspaceGovernanceConfig,
} from "@chat-sop/harness-auth";
import type {
  ProviderModulePublicState,
  ProviderPluginDescriptor,
} from "@chat-sop/provider-plugins";
import type { TrafficLightSnapshot } from "@chat-sop/harness-pi";

export interface CreatedEmployeeDefaultLlm {
  mode: string;
  model: string;
  effort?: string;
}

export interface GovernanceWorkspaceConfig extends WorkspaceGovernanceConfig {
  createdEmployeeDefaultLlm?: CreatedEmployeeDefaultLlm | null;
}

export type GovernanceHarnessAuthPolicy = Omit<HarnessAuthPolicy, "governance"> & {
  governance?: GovernanceWorkspaceConfig;
};

export type { TrafficLightSnapshot };

export {
  ALL_PERSONA_AVATARS,
  buildPixelAvatarUri,
  createRandomPixelAvatar,
  EMOJI_AVATAR_CATEGORIES,
  GROUP_ICON_PRESETS,
  isHiddenChildSubRoom,
  isPixelAvatar,
  isWorkflowSubRoom,
  parsePixelAvatar,
  PIXEL_BG_PALETTES,
  UNKNOWN_PERSONA_AVATAR,
  WORKFLOW_STAGE_MARKER,
};
export type WorkflowRepairParallelMode = "serial_on_both" | "parallel";

export type WorkflowBotInterventionTrigger =
  | "stagnant"
  | "persistent_blocker"
  | "consecutive_regressions"
  | "auto_round_threshold"
  | "manual_pause"
  | "quota_exhausted"
  | "security_overreach";

export type WorkflowInterventionRole = "backend" | "frontend";

export interface WorkflowInterventionEdit {
  role: WorkflowInterventionRole;
  file: string;
  before: string;
  after: string;
}

export interface WorkflowInterventionTests {
  backend?: string[];
  frontend?: string[];
}

export interface WorkflowBotInterventionVerification {
  status: "running" | "passed" | "failed";
  files: Array<{ role: WorkflowInterventionRole; path: string; sha256: string }>;
  checks: Array<{
    role: WorkflowInterventionRole;
    testFiles: string[];
    testFileDigests?: string[];
    passed: boolean;
    testsPassed: number;
    checkedAt: string;
  }>;
}

export interface WorkflowBotInterventionRecord {
  gateId: string;
  round: number;
  triggers: WorkflowBotInterventionTrigger[];
  openedAt: string;
  resolvedAt?: string;
  decidedBy?: WorkflowGateDecidedBy;
  choice?: WorkflowGateChoice | "re-review" | "escalate";
  reason?: string;
  diagnosis?: string;
  changedFiles?: {
    backend: string[];
    frontend: string[];
  };
  verification?: WorkflowBotInterventionVerification;
  reviewResult?: {
    round: number;
    verdict: WorkflowReviewOutput["verdict"];
    blockingCount: number;
    summary: string;
  };
  escalatedToHuman?: boolean;
}

export interface WorkflowContractMirrorRecord {
  round: number;
  path: string;
  status: "mirrored" | "skipped_dirty" | "skipped_unsafe";
  sha256?: string;
  reason?: string;
}

export interface WorkflowFinalReviewBotSignoff {
  decidedAt: string;
  round: number;
  gateId: string;
  summary: string;
}

export interface WorkflowGateAnswerResponse {
  ok: boolean;
  statusCode?: number;
  message: string;
  run?: WorkflowRunView;
}

export interface WorkflowRunSemanticFields {
  title?: string;
  proposalTitle?: string;
  displayTitle?: string;
  proposalPath?: string;
}

export type WorkflowRunView = WorkflowRunState & WorkflowRunSemanticFields;

export type WorktreeRole = "backend" | "frontend";

export type WorktreeHealthState =
  | "running"
  | "awaiting_merge"
  | "merged_cleanable"
  | "stale_dirty"
  | "missing_dir";

export interface WorktreeCommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  committedAt: string;
}

export interface WorktreeTrunkCommit extends WorktreeCommitInfo {
  behindMainCount: number | null;
}

export interface WorktreeChangedFile {
  path: string;
  status: "M" | "A" | "D" | "?";
  additions: number | null;
  deletions: number | null;
}

export interface WorkflowWorktreeArchiveSummary {
  headCommit?: WorktreeCommitInfo | null;
  aheadCount?: number | null;
  changedFileCount?: number;
  changedFilesSample?: string[];
  mergedIntoMain?: boolean;
}

export interface WorkflowWorktreeArchiveFields {
  cleanedAt?: string;
  archiveSummary?: WorkflowWorktreeArchiveSummary;
}

export interface WorktreeItem {
  runId: string;
  displayTitle: string;
  proposalTitle?: string;
  proposalId?: string;
  projectRoomId: string;
  runStatus: WorkflowRunStatus;
  stageSubRoomId: string | null;

  role: WorktreeRole;
  branch: string;
  path: string;
  exists: boolean;
  registeredInGit: boolean;

  baseCommit: WorktreeCommitInfo | null;
  headCommit: WorktreeCommitInfo | null;
  aheadCount: number | null;
  behindMainCount: number | null;
  dirtyCount: number | null;
  changedFiles: WorktreeChangedFile[];
  overlappingFiles: string[];
  healthState: WorktreeHealthState;

  runCreatedAt: string;
  runUpdatedAt: string;
  finalizedAt?: string | null;
}

export interface WorktreeEmptyDirsCleanupResponse {
  ok: true;
  removedCount: number;
  removedPaths: string[];
  skippedCount: number;
  warnings: string[];
}

export interface WorktreeOrphan {
  kind: "untracked_git_worktree" | "empty_residual_dir";
  path: string;
  branch: string | null;
}

export interface WorktreeProjectSnapshot {
  projectRoot: string;
  projectSlug: string;
  mainRepo: {
    branch: string | null;
    headCommit: WorktreeCommitInfo | null;
    mainDirtyCount: number | null;
  };
  trunkCommits: WorktreeTrunkCommit[];
  items: WorktreeItem[];
  orphans: WorktreeOrphan[];
  warnings: string[];
}

export interface WorktreeOverviewResponse {
  generatedAt: string;
  projects: WorktreeProjectSnapshot[];
}

export interface RunWorktreesResponse {
  generatedAt: string;
  runId: string;
  projectRoot: string;
  items: WorktreeItem[];
  warnings: string[];
}

export interface WorktreeDiffResponse {
  runId: string;
  role: WorktreeRole;
  file: string | null;
  diff: string;
  truncated: boolean;
  binary: boolean;
}

export interface WorktreeOrphanCleanupResponse {
  ok: boolean;
  removedPath?: string;
  kind?: WorktreeOrphan["kind"];
  warnings?: string[];
  code?: string;
  message?: string;
  requiresConfirmation?: boolean;
  confirmationId?: string;
}

export interface WorktreeErrorPayload {
  ok: false;
  code: string;
  message: string;
  requiresConfirmation?: boolean;
  warnings?: string[];
}

export type {
  FindingCategory,
  FindingOwner,
  FindingSeverity,
  ReviewVerdict,
  SubRoomOrigin,
  ThinkingEffort,
  WorkflowGateAuthority,
  WorkflowGateChoice,
  WorkflowGateDecidedBy,
  WorkflowGateDecision,
  WorkflowGateKind,
  WorkflowGateState,
  WorkflowLongTaskRecord,
  WorkflowModelCandidate,
  WorkflowOperationalCounters,
  WorkflowProfileConfig,
  WorkflowProfilesFile,
  WorkflowReviewFinding,
  WorkflowReviewOutput,
  WorkflowReviewRecord,
  WorkflowRunOptions,
  WorkflowRunState,
  WorkflowRunStatus,
  WorkflowStageAttempt,
  WorkflowStageId,
  WorkflowStageRuntimeState,
  WorkflowStageStatus,
  WorkflowStreamEvent,
  WorkflowSubRoomMeta,
};

export type {
  WorkflowDeliveryP2Item,
  WorkflowDeliveryPolicy,
  WorkflowDeliveryState,
  WorkflowDeliveryStatus,
  WorkflowDeliveryUpdatedEventCompat,
};

export type WorkflowFinalizeAction =
  | "mark_done"
  | "request_changes"
  | "cleanup_worktrees"
  | "approve_and_merge"
  | "retry_merge"
  | "mark_merged"
  | "mark_discarded";

export type WorkflowFinalizePayload =
  | {
      action: "mark_done";
    }
  | {
      action: "request_changes";
      instruction: string;
    }
  | {
      action: "cleanup_worktrees";
      force?: boolean;
      confirmationId?: string;
    }
  | {
      action: "approve_and_merge";
      policy?: WorkflowDeliveryPolicy;
      mergeInstruction?: string;
    }
  | {
      action: "retry_merge";
      mergeInstruction?: string;
    }
  | {
      action: "mark_merged";
      mergedCommits?: string[];
      targetBranch?: string;
      summary?: string;
    }
  | {
      action: "mark_discarded";
    };

export type WorkflowStreamEventCompat =
  | WorkflowStreamEvent
  | WorkflowDeliveryUpdatedEventCompat;

export type { PixelAvatarTraits };

export type {
  ChatArchiveStats,
  ChatAttachment,
  ChatDatasetRecord,
  ChatMessage,
  ContextStrategyConfig,
  ConversationSummaryBaton,
  ExecutionStep,
  GroupOriginContext,
  GroupOriginExcerpt,
  LogicalAsset,
  ModelTokenOverride,
  Persona,
  RewindFileActionResult,
  RewindFilePreviewItem,
  RewindMode,
  RewindPreviewResult,
  RewindResult,
  RolloverEvent,
  RoomAuthAction,
  RoomAuthCapability,
  RoomAuthPreset,
  RoomAuthState,
  RoomSquadState,
  ScheduledTask,
  ScheduledTaskKind,
  ScheduledTaskMode,
  ScheduledTaskPurpose,
  ScheduledTaskSelfCheckMeta,
  ScheduledTaskStatus,
  SegmentBookmark,
  SopActivationSummary,
  SopBackpropResult,
  SopGraphValidationResult,
  SopHubSnapshot,
  SopUpstreamUpdateCheck,
  SquadDelegateSpec,
  SquadDispatchRunRecord,
  SquadLiveFlowSnapshot,
  SquadPlanSpec,
  SquadRemoveSpec,
  SquadTaskNode,
  SquadTaskNodeStatus,
  InteractivePromptPayload,
  InteractiveQuestion,
  InteractiveQuestionKind,
  InteractiveQuestionOption,
  TaskPlanStep,
  TaskPlanStepStatus,
  ToolErrorLogEntry,
  TrailEntry,
  TrailSign,
  TurnTrace,
  UndoRewindResult,
  UpstreamCoreStatus,
};

export type VirtualRoom = SopVirtualRoom & { readonly segmentCount?: number };

export interface ZenGateModelInfo {
  id: string;
  contextWindow: number;
  state: string;
}

export type SummaryScope = "room_only" | "group_with_members";

export interface SummarySourceStat {
  kind: "direct" | "group" | "member_direct";
  roomId: string;
  label: string;
  personaId?: string;
  personaName?: string;
  messageCount: number;
  startAt: string | null;
  endAt: string | null;
}

export interface SummaryMemberOption {
  personaId: string;
  name: string;
  avatar: string;
  role: string;
  directRoomId: string;
  directMessageCount: number;
}

export interface EnhancedSummaryBaton extends ConversationSummaryBaton {
  scope: SummaryScope;
  isGroup: boolean;
  generatedBy: "llm" | "local";
  modelUsed?: string;
  summaryMarkdown: string;
  handoffText: string;
  sources: SummarySourceStat[];
  availableMembers?: SummaryMemberOption[];
  cached?: boolean;
}

export type {
  ApprovalDecision,
  AuthAuditEntry,
  HarnessAuthPolicy,
  PendingApprovalRequest,
  PermissionProfilePreset,
  ProviderModulePublicState,
  ProviderPluginDescriptor,
};

export interface DetectedCliRuntime {
  id: "gemini-cli" | "claude-cli" | "codex-cli" | "opencode-cli" | "ninerouter" | "zengate" | "ollama";
  binary: string;
  installed: boolean;
  resolvedPath: string | null;
}

export type LlmProviderMode =
  | "gemini-cli"
  | "claude-cli"
  | "codex-cli"
  | "opencode-cli"
  | "ninerouter"
  | "zengate"
  | "ollama"
  | "openai-compatible"
  | "demo";

export type ChannelCircuitState = "healthy" | "flaky" | "cooling" | "unavailable";

export interface ChannelHealthStatus {
  mode: LlmProviderMode;
  circuitState: ChannelCircuitState;
  fluencyScore: number;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  successRate: number | null;
  avgTtftMs: number | null;
  avgLatencyMs: number | null;
  lastLatencyMs: number | null;
  cooldownUntil: string | null;
  cooldownRemainingSec: number;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastErrorKind: string | null;
  lastErrorMessage: string | null;
  lastProbe: {
    ok: boolean;
    latencyMs: number;
    detail?: string;
    error?: string;
    probedAt: string;
    stage?: "local" | "binary" | "dns_tcp_tls" | "http_status" | "auth" | "protocol";
    httpStatus?: number;
    reachable?: boolean;
    retryable?: boolean;
    standby?: boolean;
    localOffline?: boolean;
    targetUrl?: string;
  } | null;
  statusLabelZh: string;
  statusLabelEn: string;
}

export interface FallbackPolicyStatus {
  configuredModuleId: LlmProviderMode | null;
  effectiveModuleId: LlmProviderMode | null;
  effectiveModel: string | null;
  effectiveReason:
    | "configured"
    | "last_working"
    | "free_gateway"
    | "available_module"
    | "none";
  lastWorking: { mode: LlmProviderMode; model: string; updatedAt: string } | null;
}

export type LanSleepGuardMode = "off" | "ac-only" | "always";

export interface LanInterfaceEndpoint {
  interfaceName: string;
  ip: string;
  kind: "lan" | "tailscale" | "custom" | "other";
  url: string;
  pairUrl: string;
}

export interface LanAccessStatus {
  ok: boolean;
  enabled: boolean;
  authenticated: boolean;
  isLoopback: boolean;
  requiresAuth?: boolean;
  port?: number;
  sleepGuardMode?: LanSleepGuardMode;
  sleepGuardIdleMinutes?: number;
  sleepGuard?: {
    supported: boolean;
    active: boolean;
    activeRoomIds: string[];
    globalMode: LanSleepGuardMode;
    assertionFlag: "-i" | "-s" | null;
    pid: number | null;
    idleTimeoutMs?: number;
    idleTimedOut?: boolean;
    idleRemainingMs?: number | null;
    lastActivityAt?: number;
  };
  passcode?: string;
  customRemoteUrl?: string;
  endpoints?: LanInterfaceEndpoint[];
  listener?: {
    boundIps: string[];
    errors: Record<string, string>;
  };
}

export interface ModelTokenProfileInfo {
  matched: boolean;
  familyLabel: string;
  recommendedSoftTokenLimit: number | null;
  recommendedHardTokenLimit: number | null;
  contextTier: "large-200k+" | "mid-64k-128k" | "local-compact" | "unknown";
  referenceInputUsdPer1M: number;
  referenceOutputUsdPer1M?: number;
  reasonZh: string;
  reasonEn: string;
}

export interface ActiveTokenOptimizationState {
  mode: "auto" | "manual";
  configuredLimit: number;
  effectiveLimit: number;
  effectiveSource?: "calibrated" | "manual" | "builtin" | "fallback";
  modelKey?: string;
  activeOverride?: ModelTokenOverride | null;
  presets: number[];
  provider: string;
  model: string;
  profile: ModelTokenProfileInfo;
}

export type TokenBenchmarkId = "conservative" | "standard" | "large_window";

export interface TokenBenchmarkProfile {
  id: TokenBenchmarkId;
  labelZh: string;
  labelEn: string;
  shortLabelZh: string;
  shortLabelEn: string;
  compactThresholdTokens: number;
  cliffThresholdTokens: number;
  cliffMultiplier: number;
}

export interface TokenOptimizationDailyPoint {
  date: string;
  turns: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  rawTotalTokens: number;
  rawApiEquivalentUsd: number;
  tedcubBillableTokens: number;
  baselineBillableTokens: number;
  estimatedSavedTokens: number;
  estimatedSavedUsd: number;
  rolloverCount: number;
}

export interface TokenRawModelBreakdown {
  provider: string;
  model: string;
  familyLabel: string;
  turns: number;
  toolCalls: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  apiEquivalentUsd: number;
  apiEquivalentCny: number;
  referenceInputUsdPer1M: number;
  referenceOutputUsdPer1M: number;
}

export interface TokenRawUsageSummary {
  turns: number;
  toolCalls: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  apiEquivalentUsd: number;
  apiEquivalentCny: number;
  byModel: TokenRawModelBreakdown[];
}

export interface TokenOptimizationMechanisms {
  rollover: {
    count: number;
    tedcubMedianDepth: number;
    baselineAvgDepth: number;
    savedTokens: number;
  };
  cliffShield: {
    safeRate: number;
    tedcubCliffTurns: number;
    baselineCliffTurns: number;
    savedTokens: number;
  };
  sopPrefixLock: {
    cacheHitRate: number;
    cacheReadTokens: number;
    avgSystemPromptChars: number;
    uniqueSegments: number;
  };
}

export interface TokenOptimizationSummaryResponse {
  summary: {
    days: number;
    benchmark: TokenBenchmarkProfile;
    cacheDiscountFactor: number;
    usdToCnyRate: number;
    totals: {
      turns: number;
      freshInputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      totalPromptTokens: number;
      cacheHitRate: number;
      rolloverCount: number;
      tedcubBillableTokens: number;
      baselineBillableTokens: number;
      netSavingsRate: number;
      estimatedSavedTokens: number;
      estimatedSavedUsd: number;
      estimatedSavedCny: number;
    };
    mechanisms: TokenOptimizationMechanisms;
    rawUsage: TokenRawUsageSummary;
    dailySeries: TokenOptimizationDailyPoint[];
  };
  context: ContextStrategyConfig;
  tokenOptimization: ActiveTokenOptimizationState;
}

export interface HealthInfo {
  ok: boolean;
  app?: {
    name: string;
    version: string;
    build: string;
    displayVersion: string;
  };
  runtime?: {
    pid?: number;
    startedAtMs?: number;
    prototypeRoot?: string;
    isDevMode?: boolean;
    backendStale?: boolean;
    activeTurnCount?: number;
  };
  kernelConfig: ContextStrategyConfig;
  tokenOptimization?: ActiveTokenOptimizationState;
  llm: {
    mode: LlmProviderMode;
    apiProtocol: "anthropic-messages" | "openai-completions";
    baseUrl: string;
    model: string;
    hasApiKey: boolean;
    nineRouterRunning?: boolean;
    zenGateRunning: boolean;
    ollamaRunning?: boolean;
    availableModels: ZenGateModelInfo[];
    geminiCliModels?: string[];
    /** Global default thinking effort (when the backend exposes it). */
    effort?: string | null;
    fallback?: FallbackPolicyStatus;
    channelHealth?: Record<string, ChannelHealthStatus>;
  };
  modules?: ProviderModulePublicState[];
  providers?: Array<ProviderPluginDescriptor & { active: boolean }>;
  detectedClis?: DetectedCliRuntime[];
  auth?: {
    preset: PermissionProfilePreset;
    defaultPreset?: PermissionProfilePreset;
    sandboxMode: string;
    approvalPolicy: string;
    allowedDirectoriesCount: number;
    pendingCount: number;
    governance?: GovernanceWorkspaceConfig;
  };
  trafficLight?: TrafficLightSnapshot;
  sopCore: UpstreamCoreStatus;
  hub: {
    connected: boolean;
    hubName: string;
    workspaceVersion: string;
    nodeCount: number;
    trailCount: number;
    mountsCount: number;
    runsCount: number;
  };
}

export interface RoomAuthSnapshot {
  roomId: string;
  authState: RoomAuthState;
  effectivePolicy: HarnessAuthPolicy;
  focusedDirs: string[];
  inheritedFromGroupId?: string;
  sessionGrants: string[];
}

export interface RoomAuthResponse {
  room?: VirtualRoom;
  snapshot: RoomAuthSnapshot;
  pending: PendingApprovalRequest[];
  audit: AuthAuditEntry[];
  platform?: string;
}

export interface SegmentResponse {
  segmentId: string;
  previousSegmentId: string | null;
  nextSegmentId: string | null;
  messages: ChatMessage[];
  hasMoreOlder?: boolean;
  nextBeforeTs?: number | null;
  nextBeforeId?: string | null;
  windowStartIso?: string | null;
  windowEndIso?: string | null;
}

export type TrashCharacterItem = VirtualRoom & {
  messageCount: number;
  trashReason?: "unfollowed" | "chat_cleared" | "hidden";
  trashedAt?: string;
};

export interface PagedTrashResponse {
  deletedRooms: TrashCharacterItem[];
  hasMore: boolean;
  nextBeforeTs: number | null;
  totalCount: number;
}

export interface PagedDatasetResponse {
  records: ChatDatasetRecord[];
  count: number;
  hasMore: boolean;
  nextBeforeTs: number | null;
  nextBeforeId: string | null;
  windowStartIso: string | null;
  windowEndIso: string | null;
  mode: "day_window" | "search";
}

export interface ParsedChatSearchQuery {
  raw: string;
  keywords: string[];
  sinceTs: number | null;
  untilTs: number | null;
  dateLabel: string | null;
}

export interface GlobalMessageSearchHit {
  messageId: string;
  roomId: string;
  roomName: string;
  roomKind: "direct" | "group";
  segmentId: string;
  role: ChatMessage["role"];
  personaId?: string;
  personaName?: string;
  snippet: string;
  createdAt: string;
  createdTs: number;
}

export interface GlobalMessageSearchRoomGroup {
  roomId: string;
  roomName: string;
  roomKind: "direct" | "group";
  totalHits: number;
  latestHit: GlobalMessageSearchHit;
  hits: GlobalMessageSearchHit[];
}

export interface GlobalMessageSearchResult {
  query: string;
  parsed: ParsedChatSearchQuery;
  totalHits: number;
  groups: GlobalMessageSearchRoomGroup[];
}

export interface LlmSwitchedEvent {
  type: "llm_switched";
  roomId: string;
  mode: LlmProviderMode;
  model: string;
  previousMode: LlmProviderMode;
  previousModel: string;
  reason: "fallback";
  temporary?: boolean;
  room?: VirtualRoom;
  llm?: HealthInfo["llm"];
  modules?: ProviderModulePublicState[];
}

export interface StreamHandlers {
  onRunStarted?: (ev: {
    runId: string;
    roomId: string | null;
    kind?: "chat" | "group_review";
  }) => void;
  onRoomCreated?: (room: VirtualRoom) => void;
  onSpeakerResolved?: (persona: Persona, room: VirtualRoom) => void;
  onPersonaInitialized?: (persona: Persona, room: VirtualRoom) => void;
  onLlmSwitched?: (ev: LlmSwitchedEvent) => void;
  onStatus?: (text: string) => void;
  onStepUpsert?: (step: ExecutionStep) => void;
  onPlanUpdate?: (steps: TaskPlanStep[]) => void;
  onInteractivePrompt?: (prompt: InteractivePromptPayload) => void;
  onDelta?: (delta: string) => void;
  onToolStart?: (toolName: string) => void;
  onToolEnd?: (toolName: string, status: string, durationMs: number) => void;
  onPermissionRequest?: (request: PendingApprovalRequest) => void;
  onPermissionResolved?: (ev: {
    requestId: string;
    roomId?: string;
    allowed: boolean;
    decision: string;
    reason: string;
  }) => void;
  onAborted?: (ev: {
    roomId: string;
    partialSaved: boolean;
    userMessage?: ChatMessage;
    assistantMessage?: ChatMessage;
    restoredUserText?: string;
    restoredAttachments?: ChatAttachment[];
    room?: VirtualRoom;
  }) => void | Promise<void>;
  onDone?: (result: {
    userMessage: ChatMessage;
    assistantMessage: ChatMessage;
    rollover: RolloverEvent;
    room: VirtualRoom;
    steps?: ExecutionStep[];
    plan?: TaskPlanStep[];
    interactivePrompt?: InteractivePromptPayload;
    sopActivation?: SopActivationSummary;
    trace: TurnTrace;
  }) => void | Promise<void>;
  onReviewStarted?: GroupReviewHandlers["onStarted"];
  onReviewMemberStart?: GroupReviewHandlers["onMemberStart"];
  onReviewMemberDelta?: GroupReviewHandlers["onMemberDelta"];
  onReviewMemberDone?: GroupReviewHandlers["onMemberDone"];
  onReviewLeadStart?: GroupReviewHandlers["onLeadStart"];
  onReviewLeadDelta?: GroupReviewHandlers["onLeadDelta"];
  onReviewLeadDone?: GroupReviewHandlers["onLeadDone"];
  onReviewAborted?: GroupReviewHandlers["onAborted"];
  onReviewDone?: GroupReviewHandlers["onDone"];
  onTurnSnapshot?: (snap: ActiveTurnSnapshot) => void;
  onTurnIdle?: (
    roomId: string,
    meta?: { recentlyFinishedAt: number | null; lastStatus: string | null },
  ) => void;
  onError?: (message: string) => void | Promise<void>;
}

export interface ActiveGroupReviewMemberSnapshot {
  personaId: string;
  name: string;
  avatar: string;
  role: string;
  focus?: string;
  status: "waiting" | "streaming" | "done" | "error";
  text: string;
  durationMs?: number;
  error?: string;
}

export interface ActiveGroupReviewLeadSummarySnapshot {
  personaId: string;
  name: string;
  avatar: string;
  role: string;
  status: "streaming" | "done" | "error";
  text: string;
  error?: string;
}

export interface ActiveGroupReviewSnapshot {
  reviewId: string;
  topic: string;
  members: ActiveGroupReviewMemberSnapshot[];
  leadSummary?: ActiveGroupReviewLeadSummarySnapshot;
}

export interface ActiveTurnSnapshot {
  type: "turn_snapshot";
  kind?: "chat" | "group_review";
  runId: string;
  roomId: string;
  startedAt: number;
  userText: string;
  attachments?: ChatAttachment[];
  persona?: Persona;
  room?: VirtualRoom;
  steps: ExecutionStep[];
  plan?: TaskPlanStep[];
  interactivePrompt?: InteractivePromptPayload;
  pendingApprovals?: PendingApprovalRequest[];
  text: string;
  model?: string;
  review?: ActiveGroupReviewSnapshot;
}

export interface GroupReviewHandlers {
  onRunStarted?: (ev: { runId: string; roomId: string | null }) => void;
  onStarted?: (ev: {
    reviewId: string;
    topicMessage: ChatMessage;
    members: Array<{ personaId: string; name: string; avatar: string; role: string; focus?: string }>;
    sopActivation?: SopActivationSummary;
  }) => void;
  onMemberStart?: (ev: {
    reviewId: string;
    personaId: string;
    personaName: string;
    personaAvatar: string;
    personaRole: string;
  }) => void;
  onMemberDelta?: (ev: { reviewId: string; personaId: string; text: string }) => void;
  onMemberDone?: (ev: {
    reviewId: string;
    personaId: string;
    message: ChatMessage;
    durationMs: number;
    error?: string;
  }) => void;
  onLeadStart?: (ev: {
    reviewId: string;
    personaId: string;
    personaName: string;
    personaAvatar: string;
    personaRole: string;
  }) => void;
  onLeadDelta?: (ev: { reviewId: string; personaId: string; text: string }) => void;
  onLeadDone?: (ev: {
    reviewId: string;
    personaId: string;
    message?: ChatMessage;
    error?: string;
  }) => void;
  onAborted?: (ev: {
    reviewId: string;
    room: VirtualRoom;
    topicMessage: ChatMessage;
    opinions: ChatMessage[];
  }) => void | Promise<void>;
  onDone?: (ev: {
    reviewId: string;
    room: VirtualRoom;
    topicMessage: ChatMessage;
    opinions: ChatMessage[];
    leadSummaryMessage?: ChatMessage;
  }) => void | Promise<void>;
  onError?: (message: string) => void | Promise<void>;
}

export interface ActiveTurnStatusItem {
  roomId: string;
  runId: string;
  status: "running" | "waiting_approval";
  startedAt: number;
}

export interface RoomTurnStatusEvent {
  type: "turn_status";
  roomId: string;
  runId: string;
  source?: "chat" | "schedule" | "dispatch";
  status: "running" | "waiting_approval" | "completed" | "aborted" | "error";
  startedAt?: number;
  room?: VirtualRoom;
  partialSaved?: boolean;
  hasInteractivePrompt?: boolean;
  error?: string;
  /** Per-room context occupancy / cache telemetry (folded into `room` when both are present). */
  contextTelemetry?: Record<string, unknown>;
  timestamp: number;
}

/**
 * Fold a top-level `contextTelemetry` (SSE `done` result / `turn_status`) into the carried room so
 * existing room upserts propagate it to the composer without extra wiring.
 */
function foldContextTelemetry<T extends { room?: VirtualRoom | null }>(target: T, telemetry: unknown): T {
  if (!target || !target.room || !telemetry || typeof telemetry !== "object") return target;
  return { ...target, room: { ...target.room, contextTelemetry: telemetry } as VirtualRoom };
}

export interface SchedulerTriggeredEvent {
  type: "scheduler_triggered";
  taskId: string;
  mode: ScheduledTaskMode;
  purpose?: ScheduledTaskPurpose;
  selfCheckMeta?: ScheduledTaskSelfCheckMeta;
  title: string;
  prompt: string;
  preview?: string;
  roomId: string;
  roomName: string;
  personaId?: string;
  personaName?: string;
  personaAvatar?: string;
  triggeredAt: string;
}

export interface PluginOpenPaneEvent {
  type: "plugin_open_pane";
  pluginId: string;
  reason?: string;
  ts: number;
}

export interface DesktopControlStatus {
  id: "desktop-control";
  enabled: boolean;
  bundled: boolean;
  externalConfigured: boolean;
  owner: "tedcub" | "external" | "none";
  binaryPath: string | null;
  version: string | null;
  platformSupported: boolean;
  ready: boolean;
  reason?: string;
}

export interface BrowserControlStatus {
  id: "browser-control";
  enabled: boolean;
  bundled: boolean;
  externalConfigured: boolean;
  owner: "tedcub" | "external" | "none";
  hostScriptPath: string | null;
  extensionSourceDir: string | null;
  extensionDir: string;
  extensionReady: boolean;
  version: string | null;
  connected: boolean;
  bridgeRunning?: boolean;
  liveConnected?: boolean;
  pairedClients: number;
  ready: boolean;
  reason?: string;
  extensionReloadNeeded?: boolean;
  extensionAutoSyncedFrom?: string | null;
}

export interface CoreCapabilitiesStatusSnapshot {
  checkedAt: string;
  desktop: DesktopControlStatus;
  browser: BrowserControlStatus;
}

export interface PrepareExtensionResult {
  ok: boolean;
  extensionDir: string;
  version: string | null;
  synced: boolean;
  message: string;
  status: CoreCapabilitiesStatusSnapshot;
}

export interface IosSimulatorPluginStatus {
  id: "ios-simulator";
  platformSupported: boolean;
  xcodeAvailable: boolean;
  repoUrl: string;
  installDir: string;
  installed: boolean;
  helpersBuilt: boolean;
  enabled: boolean;
  autoShutdownOnTabClose: boolean;
  running: boolean;
  port: number | null;
  pid: number | null;
  installing: boolean;
  installStage: string;
  installError: string | null;
  commitSha: string | null;
  installedAt: string | null;
}

export interface GlobalTurnEventsHandlers {
  onSnapshot?: (payload: {
    runningRoomIds: string[];
    recentlyFinishedRoomIds?: string[];
    statuses: ActiveTurnStatusItem[];
  }) => void;
  onStatus?: (ev: RoomTurnStatusEvent) => void;
  onSchedulerUpdated?: () => void;
  onSchedulerTriggered?: (ev: SchedulerTriggeredEvent) => void;
  onPluginOpenPane?: (ev: PluginOpenPaneEvent) => void;
  onRoomUpdated?: (room: VirtualRoom) => void;
  onRoomDeleted?: (roomId: string) => void;
  onRoomMessagesUpdated?: (ev: { roomId: string; room?: VirtualRoom }) => void;
  onPendingApprovalsSnapshot?: (pending: PendingApprovalRequest[]) => void;
  onPermissionRequest?: (request: PendingApprovalRequest) => void;
  onPermissionResolved?: (ev: { requestId: string; roomId?: string }) => void;
  onTrafficLightUpdated?: (snapshot: TrafficLightSnapshot) => void;
}

export class ConnectivityApiError extends Error {
  readonly status: number;
  readonly missingRoute: boolean;

  constructor(message: string, options: { status: number; missingRoute: boolean }) {
    super(message);
    this.name = "ConnectivityApiError";
    this.status = options.status;
    this.missingRoute = options.missingRoute;
  }
}

function safeParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isHtmlPayload(res: Response, bodyText: string): boolean {
  const contentType = res.headers.get("content-type") || "";
  if (/text\/html/i.test(contentType)) return true;
  return /^<!doctype\s+html\b|^<html\b/i.test(bodyText.trimStart());
}

async function throwConnectivityHttpError(res: Response): Promise<never> {
  const errText = await res.text();
  const parsed = safeParseJsonObject(errText);
  if (res.status === 401 && parsed?.lanAuthRequired && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("tedcub:lan-auth-required"));
  }
  const serverMessage = typeof parsed?.error === "string" && parsed.error.trim() ? parsed.error.trim() : null;
  const plainTextMessage =
    !serverMessage && errText.trim() && !isHtmlPayload(res, errText) ? errText.trim() : null;
  const message = serverMessage || plainTextMessage || `HTTP ${res.status}`;
  throw new ConnectivityApiError(message, {
    status: res.status,
    missingRoute: res.status === 404,
  });
}

async function parseConnectivityJsonOk(res: Response): Promise<unknown> {
  const text = await res.text();
  if (isHtmlPayload(res, text)) {
    throw new ConnectivityApiError("Connectivity endpoint unavailable", {
      status: res.status,
      missingRoute: true,
    });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ConnectivityApiError(`Invalid JSON response (HTTP ${res.status})`, {
      status: res.status,
      missingRoute: false,
    });
  }
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    const errText = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = JSON.parse(errText);
      if (raw && typeof raw === "object") {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    if (res.status === 401 && parsed?.lanAuthRequired && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("tedcub:lan-auth-required"));
    }
    const parsedMsg =
      typeof parsed?.error === "string" && parsed.error.trim()
        ? parsed.error
        : typeof parsed?.message === "string" && parsed.message.trim()
          ? parsed.message
          : "";
    const err = new Error(parsedMsg || errText || `HTTP ${res.status}`) as Error & {
      status?: number;
      payload?: Record<string, unknown>;
    };
    err.status = res.status;
    if (parsed) {
      err.payload = parsed;
    }
    throw err;
  }
  return (await res.json()) as T;
}

async function consumeRawSseStream(
  url: string,
  payload: Record<string, unknown> | null,
  onEvent: (ev: Record<string, any>) => void | Promise<void>,
  signal?: AbortSignal,
) {
  let res: Response;
  try {
    res = await fetch(
      url,
      payload === null
        ? {
            method: "GET",
            headers: {
              Accept: "text/event-stream",
            },
            signal,
          }
        : {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream",
            },
            body: JSON.stringify(payload),
            signal,
          },
    );
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === "AbortError") {
      return;
    }
    throw err;
  }
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const processChunk = async (chunk: string) => {
    const dataLines = chunk
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim());
    if (dataLines.length === 0) return;
    const dataStr = dataLines.join("\n");
    try {
      const ev = JSON.parse(dataStr) as Record<string, any>;
      await onEvent(ev);
    } catch {
      // ignore malformed / heartbeat
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split(/\r?\n\r?\n/);
      buffer = chunks.pop() || "";
      for (const chunk of chunks) {
        await processChunk(chunk);
      }
    }
    if (buffer.trim()) {
      await processChunk(buffer);
    }
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === "AbortError") {
      return;
    }
    throw err;
  }
}

async function consumeSseStream(
  url: string,
  payload: Record<string, unknown> | null,
  handlers: StreamHandlers,
  signal?: AbortSignal,
) {
  await consumeRawSseStream(
    url,
    payload,
    async (ev) => {
      if (ev.type === "run_started" && ev.runId) {
        handlers.onRunStarted?.({
          runId: String(ev.runId),
          roomId: typeof ev.roomId === "string" ? ev.roomId : null,
          kind: ev.kind === "group_review" ? "group_review" : "chat",
        });
      } else if (ev.type === "turn_snapshot") {
        handlers.onTurnSnapshot?.(ev as ActiveTurnSnapshot);
      } else if (ev.type === "turn_idle") {
        handlers.onTurnIdle?.(String(ev.roomId || ""), {
          recentlyFinishedAt:
            typeof ev.recentlyFinishedAt === "number" ? ev.recentlyFinishedAt : null,
          lastStatus: typeof ev.lastStatus === "string" ? ev.lastStatus : null,
        });
      } else if (ev.type === "room_created" && ev.room) {
        handlers.onRoomCreated?.(ev.room);
      } else if (ev.type === "speaker_resolved" && ev.persona && ev.room) {
        handlers.onSpeakerResolved?.(ev.persona, ev.room);
      } else if (ev.type === "persona_initialized" && ev.persona && ev.room) {
        handlers.onPersonaInitialized?.(ev.persona, ev.room);
      } else if (ev.type === "llm_switched" && ev.mode && ev.model) {
        handlers.onLlmSwitched?.(ev as LlmSwitchedEvent);
      } else if (ev.type === "status") handlers.onStatus?.(ev.text);
      else if (ev.type === "step_upsert" && ev.step) handlers.onStepUpsert?.(ev.step);
      else if (ev.type === "plan_update" && Array.isArray(ev.steps)) {
        handlers.onPlanUpdate?.(ev.steps as TaskPlanStep[]);
      } else if (ev.type === "interactive_prompt" && ev.prompt) {
        handlers.onInteractivePrompt?.(ev.prompt as InteractivePromptPayload);
      } else if (ev.type === "delta") handlers.onDelta?.(ev.text);
      else if (ev.type === "tool_start") handlers.onToolStart?.(ev.toolName);
      else if (ev.type === "tool_end") handlers.onToolEnd?.(ev.toolName, ev.status, ev.durationMs);
      else if (ev.type === "permission_request" && ev.request) {
        handlers.onPermissionRequest?.(ev.request as PendingApprovalRequest);
      } else if (ev.type === "permission_resolved" && ev.requestId) {
        handlers.onPermissionResolved?.({
          requestId: String(ev.requestId),
          roomId: typeof ev.roomId === "string" ? ev.roomId : undefined,
          allowed: Boolean(ev.allowed),
          decision: String(ev.decision || ""),
          reason: String(ev.reason || ""),
        });
      } else if (ev.type === "review_started") handlers.onReviewStarted?.(ev as any);
      else if (ev.type === "review_member_start") handlers.onReviewMemberStart?.(ev as any);
      else if (ev.type === "review_member_delta") handlers.onReviewMemberDelta?.(ev as any);
      else if (ev.type === "review_member_done") handlers.onReviewMemberDone?.(ev as any);
      else if (ev.type === "review_lead_start") handlers.onReviewLeadStart?.(ev as any);
      else if (ev.type === "review_lead_delta") handlers.onReviewLeadDelta?.(ev as any);
      else if (ev.type === "review_lead_done") handlers.onReviewLeadDone?.(ev as any);
      else if (ev.type === "review_aborted") await handlers.onReviewAborted?.(ev as any);
      else if (ev.type === "review_done") await handlers.onReviewDone?.(ev as any);
      else if (ev.type === "aborted") await handlers.onAborted?.(ev as any);
      else if (ev.type === "done") {
        await handlers.onDone?.(
          foldContextTelemetry(ev.result, ev.result?.contextTelemetry ?? ev.contextTelemetry),
        );
      }
      else if (ev.type === "error") await handlers.onError?.(ev.message || ev.error || "未知错误");
      else if (ev.error) await handlers.onError?.(ev.error);
    },
    signal,
  );
}

export interface PiToolDescriptor {
  name: string;
  label: string;
  category: "sop" | "filesystem" | "channel";
  capability: "read" | "edit" | "exec" | "web" | "mcp";
  description: string;
  layer: "pi-core";
}

export type PiSkillSource =
  | "builtin"
  | "sop-hub"
  | "pi"
  | "local";

export interface PiSkillDescriptor {
  id: string;
  name: string;
  description: string;
  source: PiSkillSource;
  path: string;
}

export interface PiMcpServerDescriptor {
  name: string;
  transport: "stdio" | "http" | "sse" | "unknown";
  commandOrUrl: string;
  source: "tedcub" | "pi" | "external";
  disabled?: boolean;
  configPath: string;
  description?: string;
  toolCount?: number;
  toolNames?: string[];
  runtimeInjected?: boolean;
}

export interface PiContextPluginDescriptor {
  id: string;
  name: string;
  description?: string;
  linkedUiPluginId?: string;
}

export interface PiProviderPluginDescriptor {
  id: string;
  name: string;
  nameZh?: string;
  shortName: string;
  shortNameZh?: string;
  kind: "model-api" | "external-agent";
  active: boolean;
  description: string;
  descriptionZh?: string;
  capabilities: {
    streamingThought: boolean;
    permissionBridge: boolean;
    ownsHarnessTools: boolean;
    usageSemantics: "per-step" | "turn-cumulative";
  };
}

export interface PiCapabilitiesSnapshot {
  scannedAt: string;
  piSdkVersion: string;
  layerBoundary: {
    uiLayer: string;
    piLayer: string;
    providerLayer: string;
  };
  tools: PiToolDescriptor[];
  skills: PiSkillDescriptor[];
  mcpServers: PiMcpServerDescriptor[];
  contextPlugins?: PiContextPluginDescriptor[];
  providerPlugins?: PiProviderPluginDescriptor[];
  counts: {
    tools: number;
    skills: number;
    mcpServers: number;
    contextPlugins?: number;
    providerPlugins?: number;
  };
}

export interface ArtifactMeta {
  name: string;
  path: string;
  dirPath: string;
  ext: string;
  isDirectory: boolean;
  isPackage?: boolean;
  size: number;
  mtime: string;
  mimeType: string;
  previewKind:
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
    | "unsupported";
  textContent?: string;
  truncated?: boolean;
  rawUrl: string;
}

export const api = {
  health: (signal?: AbortSignal) => jsonFetch<HealthInfo>("/api/health", { signal }),
  devReloadCore: () =>
    jsonFetch<{
      ok: boolean;
      restarting?: boolean;
      busy?: boolean;
      activeTurnCount?: number;
      error?: string;
    }>("/api/dev/reload-core", {
      method: "POST",
    }),
  getHub: (signal?: AbortSignal) =>
    jsonFetch<{ hub: SopHubSnapshot; sopCore: UpstreamCoreStatus }>("/api/hub", { signal }),
  syncSopCore: (source: "local" | "upstream") =>
    jsonFetch<{ ok: boolean; status: UpstreamCoreStatus; message: string }>("/api/sop/sync", {
      method: "POST",
      body: JSON.stringify({ source }),
    }),
  checkSopUpdate: () => jsonFetch<SopUpstreamUpdateCheck>("/api/sop/check-update"),
  checkAppUpdate: (lang: "en" | "zh-CN" = "zh-CN") =>
    jsonFetch<{
      status:
        | "idle"
        | "checking"
        | "up_to_date"
        | "available"
        | "downloading"
        | "verifying"
        | "installing"
        | "error";
      currentVersion: string;
      currentBuild: number;
      progress: number;
      message?: string;
      checkedAt?: number;
      manifestUrl?: string;
      release?: {
        version: string;
        build: number;
        downloadUrl: string;
        publishedAt?: string;
        sizeBytes?: number;
        notes?: string;
        releasePageUrl?: string;
      };
    }>(`/api/update/check?lang=${lang === "en" ? "en" : "zh-Hans"}`),
  validateSopGraph: () => jsonFetch<SopGraphValidationResult>("/api/sop/validate"),
  backpropSopNote: (unitRef: string, title: string, note: string) =>
    jsonFetch<SopBackpropResult>("/api/sop/backprop", {
      method: "POST",
      body: JSON.stringify({ unitRef, title, note }),
    }),
  testSopActivate: (query: string) =>
    jsonFetch<{ summary: SopActivationSummary; promptBlock: string }>("/api/sop/activate", {
      method: "POST",
      body: JSON.stringify({ query }),
    }),

  listRooms: (signal?: AbortSignal) =>
    jsonFetch<{ rooms: VirtualRoom[]; personas: Persona[] }>("/api/rooms", { signal }),
  listPersonas: () => jsonFetch<{ personas: Persona[] }>("/api/personas"),
  createPersona: (payload: {
    name: string;
    role?: string;
    bio?: string;
    systemPrompt?: string;
    avatar?: string;
    inContacts?: boolean;
  }) =>
    jsonFetch<{ persona: Persona }>("/api/personas", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updatePersona: (
    personaId: string,
    payload: Partial<
      Pick<Persona, "name" | "avatar" | "role" | "bio" | "systemPrompt" | "accentColor" | "inContacts">
    >,
  ) =>
    jsonFetch<{ persona: Persona; rooms: VirtualRoom[]; personas?: Persona[] }>(`/api/personas/${personaId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  setPersonaInContacts: (personaId: string, inContacts: boolean) =>
    jsonFetch<{ persona: Persona; rooms: VirtualRoom[]; personas: Persona[] }>(
      `/api/personas/${personaId}/contacts`,
      {
        method: "POST",
        body: JSON.stringify({ inContacts }),
      },
    ),

  updateRoom: (
    roomId: string,
    payload: {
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
      squadState?: RoomSquadState | null;
    },
  ) =>
    jsonFetch<{ room: VirtualRoom; rooms: VirtualRoom[]; personas: Persona[] }>(`/api/rooms/${roomId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  getRoom: (roomId: string) =>
    jsonFetch<{ room: VirtualRoom }>(`/api/rooms/${roomId}`),

  clearRoomChat: (roomId: string) =>
    jsonFetch<{ cleared: boolean; room: VirtualRoom | null; rooms: VirtualRoom[]; personas: Persona[] }>(
      `/api/rooms/${roomId}/clear-chat`,
      { method: "POST" },
    ),

  deleteRoom: (roomId: string) =>
    jsonFetch<{ deleted: boolean; rooms: VirtualRoom[]; personas: Persona[] }>(
      `/api/rooms/${roomId}`,
      { method: "DELETE" },
    ),

  dissolveGroup: (groupId: string) =>
    jsonFetch<{
      dissolvedGroupId: string;
      releasedRoomIds: string[];
      rooms: VirtualRoom[];
      personas: Persona[];
    }>(`/api/groups/${groupId}/dissolve`, { method: "POST" }),

  getGroupMemberRooms: (groupId: string) =>
    jsonFetch<{ memberRooms: Record<string, VirtualRoom>; rooms: VirtualRoom[] }>(
      `/api/groups/${groupId}/member-rooms`,
    ),

  listSegmentBookmarks: (roomId: string) =>
    jsonFetch<{ bookmarks: SegmentBookmark[] }>(`/api/rooms/${roomId}/segments`),

  runGroupReviewStream: (
    groupId: string,
    topic: string,
    handlers: GroupReviewHandlers,
    memberPersonaIds?: string[],
    signal?: AbortSignal,
    runId?: string,
    locale?: "en" | "zh-CN",
    options?: {
      memberFocusById?: Record<string, string>;
      leadPersonaId?: string;
      skipTopicMessage?: boolean;
    },
  ) =>
    consumeRawSseStream(
      `/api/groups/${groupId}/review/stream`,
      {
        topic,
        memberPersonaIds,
        runId,
        locale,
        ...(options?.memberFocusById ? { memberFocusById: options.memberFocusById } : {}),
        ...(options?.leadPersonaId ? { leadPersonaId: options.leadPersonaId } : {}),
        ...(options?.skipTopicMessage ? { skipTopicMessage: true } : {}),
      },
      async (ev) => {
        if (ev.type === "run_started" && ev.runId) {
          handlers.onRunStarted?.({
            runId: String(ev.runId),
            roomId: typeof ev.roomId === "string" ? ev.roomId : null,
          });
        } else if (ev.type === "review_started") handlers.onStarted?.(ev as any);
        else if (ev.type === "review_member_start") handlers.onMemberStart?.(ev as any);
        else if (ev.type === "review_member_delta") handlers.onMemberDelta?.(ev as any);
        else if (ev.type === "review_member_done") handlers.onMemberDone?.(ev as any);
        else if (ev.type === "review_lead_start") handlers.onLeadStart?.(ev as any);
        else if (ev.type === "review_lead_delta") handlers.onLeadDelta?.(ev as any);
        else if (ev.type === "review_lead_done") handlers.onLeadDone?.(ev as any);
        else if (ev.type === "review_aborted") await handlers.onAborted?.(ev as any);
        else if (ev.type === "review_done") await handlers.onDone?.(ev as any);
        else if (ev.type === "error") await handlers.onError?.(ev.message || ev.error || "未知错误");
        else if (ev.error) await handlers.onError?.(ev.error);
      },
      signal,
    ),

  createGroup: (payload: {
    name?: string;
    icon?: string;
    goal?: string;
    leadPersonaId?: string;
    personaIds: string[];
    preferredLlm?: VirtualRoom["preferredLlm"] | null;
  }) =>
    jsonFetch<{ room: VirtualRoom; rooms: VirtualRoom[] }>("/api/groups", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  addOrMergeMember: (targetRoomId: string, personaId: string) =>
    jsonFetch<{
      room: VirtualRoom;
      createdNewGroup: boolean;
      alreadyMember?: boolean;
      addedPersona: Persona;
      rooms: VirtualRoom[];
    }>(`/api/rooms/${targetRoomId}/members`, {
      method: "POST",
      body: JSON.stringify({ personaId }),
    }),

  removeGroupMember: (roomId: string, personaId: string) =>
    jsonFetch<{ room: VirtualRoom; rooms: VirtualRoom[] }>(
      `/api/rooms/${roomId}/members/${personaId}`,
      { method: "DELETE" },
    ),

  getMessages: (
    roomId: string,
    segmentId?: string,
    options?: { beforeTs?: number; beforeId?: string; limit?: number; windowHours?: number },
  ) => {
    const sp = new URLSearchParams();
    if (segmentId) sp.set("segmentId", segmentId);
    if (options?.beforeTs !== undefined) sp.set("beforeTs", String(options.beforeTs));
    if (options?.beforeId) sp.set("beforeId", options.beforeId);
    if (options?.limit !== undefined) sp.set("limit", String(options.limit));
    if (options?.windowHours !== undefined) sp.set("windowHours", String(options.windowHours));
    const qs = sp.toString();
    return jsonFetch<SegmentResponse>(`/api/rooms/${roomId}/messages${qs ? `?${qs}` : ""}`);
  },

  openDirectChat: (
    personaId: string,
    options?: { observeOnly?: boolean; groupRoomId?: string },
  ) =>
    jsonFetch<{ room: VirtualRoom; rooms: VirtualRoom[]; personas: Persona[] }>(
      `/api/personas/${personaId}/open-direct`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options || {}),
      },
    ),

  unfollowPersona: (personaId: string) =>
    jsonFetch<{ unfollowed: boolean; rooms: VirtualRoom[]; personas: Persona[] }>(
      `/api/personas/${personaId}/unfollow`,
      { method: "POST" },
    ),

  uploadFile: async (file: File): Promise<ChatAttachment> => {
    const base64Data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("读取文件失败"));
      reader.readAsDataURL(file);
    });
    const res = await jsonFetch<{ attachment: ChatAttachment }>("/api/uploads", {
      method: "POST",
      body: JSON.stringify({
        name: file.name,
        mimeType: file.type || "application/octet-stream",
        base64Data,
      }),
    });
    return res.attachment;
  },

  generateSummary: (
    roomId: string,
    options?: {
      scope?: SummaryScope;
      memberPersonaIds?: string[];
      forceRefresh?: boolean;
      mode?: "auto" | "fast";
      signal?: AbortSignal;
    },
  ) =>
    jsonFetch<{ summary: EnhancedSummaryBaton }>(`/api/rooms/${roomId}/summary`, {
      method: "POST",
      body: JSON.stringify({
        scope: options?.scope,
        memberPersonaIds: options?.memberPersonaIds,
        forceRefresh: options?.forceRefresh,
        mode: options?.mode,
      }),
      signal: options?.signal,
    }),

  getArchiveStats: () => jsonFetch<{ stats: ChatArchiveStats }>("/api/archive/stats"),
  listDeletedRooms: (params?: { beforeTs?: number; limit?: number }) => {
    const sp = new URLSearchParams();
    if (params?.beforeTs !== undefined) sp.set("beforeTs", String(params.beforeTs));
    if (params?.limit !== undefined) sp.set("limit", String(params.limit));
    const qs = sp.toString();
    return jsonFetch<PagedTrashResponse>(`/api/archive/deleted${qs ? `?${qs}` : ""}`);
  },
  restoreDeletedRoom: (roomId: string) =>
    jsonFetch<{
      room: VirtualRoom;
      rooms: VirtualRoom[];
      personas: Persona[];
      deletedRooms: TrashCharacterItem[];
      hasMore?: boolean;
      nextBeforeTs?: number | null;
      totalCount?: number;
      stats: ChatArchiveStats;
    }>(`/api/archive/rooms/${roomId}/restore`, { method: "POST" }),
  purgeDeletedRoom: (roomId: string) =>
    jsonFetch<{
      purged: boolean;
      deletedRooms: TrashCharacterItem[];
      hasMore?: boolean;
      nextBeforeTs?: number | null;
      totalCount?: number;
      stats: ChatArchiveStats;
    }>(`/api/archive/rooms/${roomId}`, { method: "DELETE" }),
  purgeDeletedRoomsBatch: (payload: { roomIds?: string[]; purgeAll?: boolean }) =>
    jsonFetch<{
      purgedCount: number;
      deletedRooms: TrashCharacterItem[];
      hasMore?: boolean;
      nextBeforeTs?: number | null;
      totalCount?: number;
      stats: ChatArchiveStats;
    }>("/api/archive/trash/purge-batch", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  clearAllActiveChats: () =>
    jsonFetch<{
      clearedCount: number;
      rooms: VirtualRoom[];
      personas: Persona[];
      deletedRooms: TrashCharacterItem[];
      hasMore?: boolean;
      nextBeforeTs?: number | null;
      totalCount?: number;
      stats: ChatArchiveStats;
    }>("/api/archive/clear-all-chats", { method: "POST" }),
  queryDataset: (params?: {
    q?: string;
    roomId?: string;
    beforeTs?: number;
    beforeId?: string;
    windowHours?: number;
    limit?: number;
    includeDeleted?: boolean;
  }) => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set("q", params.q);
    if (params?.roomId) sp.set("roomId", params.roomId);
    if (params?.beforeTs !== undefined) sp.set("beforeTs", String(params.beforeTs));
    if (params?.beforeId) sp.set("beforeId", params.beforeId);
    if (params?.windowHours !== undefined) sp.set("windowHours", String(params.windowHours));
    if (params?.limit) sp.set("limit", String(params.limit));
    if (params?.includeDeleted !== undefined) {
      sp.set("includeDeleted", params.includeDeleted ? "1" : "0");
    }
    const qs = sp.toString();
    return jsonFetch<PagedDatasetResponse>(`/api/dataset/query${qs ? `?${qs}` : ""}`);
  },

  sendDraftMessageStream: (
    text: string,
    handlers: StreamHandlers,
    options?: {
      attachments?: ChatAttachment[];
      signal?: AbortSignal;
      locale?: "en" | "zh-CN";
      runId?: string;
      disabledContextPlugins?: string[];
      authPreset?: PermissionProfilePreset;
    },
  ) =>
    consumeSseStream(
      "/api/chats/draft/messages/stream",
      {
        text,
        attachments: options?.attachments,
        locale: options?.locale,
        runId: options?.runId,
        disabledContextPlugins: options?.disabledContextPlugins,
        authPreset: options?.authPreset,
      },
      handlers,
      options?.signal,
    ),

  recordRoomMessage: (
    roomId: string,
    payload: {
      role: "user" | "assistant" | "system";
      content: string;
      personaId?: string;
      meta?: Record<string, unknown>;
    },
  ) =>
    jsonFetch<{ message: ChatMessage; room: VirtualRoom; rooms: VirtualRoom[] }>(
      `/api/rooms/${roomId}/messages/record`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  sendMessageStream: (
    roomId: string,
    text: string,
    handlers: StreamHandlers,
    options?: {
      personaId?: string;
      groupContextId?: string;
      attachments?: ChatAttachment[];
      autoHostIfUnspecified?: boolean;
      signal?: AbortSignal;
      locale?: "en" | "zh-CN";
      runId?: string;
      disabledContextPlugins?: string[];
      skipPersistUserMessage?: boolean;
      steerContinuation?: boolean;
    },
  ) =>
    consumeSseStream(
      `/api/rooms/${roomId}/messages/stream`,
      {
        text,
        personaId: options?.personaId,
        groupContextId: options?.groupContextId,
        attachments: options?.attachments,
        autoHostIfUnspecified: options?.autoHostIfUnspecified,
        locale: options?.locale,
        runId: options?.runId,
        disabledContextPlugins: options?.disabledContextPlugins,
        skipPersistUserMessage: options?.skipPersistUserMessage,
        steerContinuation: options?.steerContinuation,
      },
      handlers,
      options?.signal,
    ),

  listActiveTurns: () =>
    jsonFetch<{
      runningRoomIds: string[];
      recentlyFinishedRoomIds?: string[];
      statuses?: ActiveTurnStatusItem[];
    }>("/api/rooms/active-turns"),

  subscribeGlobalTurnEvents: (handlers: GlobalTurnEventsHandlers): (() => void) => {
    if (typeof EventSource === "undefined") {
      return () => {};
    }
    const es = new EventSource("/api/rooms/turn-events");
    const onSnapshot = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as {
          runningRoomIds?: string[];
          recentlyFinishedRoomIds?: string[];
          statuses?: ActiveTurnStatusItem[];
        };
        handlers.onSnapshot?.({
          runningRoomIds: Array.isArray(data.runningRoomIds) ? data.runningRoomIds : [],
          recentlyFinishedRoomIds: Array.isArray(data.recentlyFinishedRoomIds)
            ? data.recentlyFinishedRoomIds
            : [],
          statuses: Array.isArray(data.statuses) ? data.statuses : [],
        });
      } catch {
        // Ignore malformed frame
      }
    };
    const onTurnStatus = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as RoomTurnStatusEvent;
        if (data && data.roomId) {
          handlers.onStatus?.(foldContextTelemetry(data, data.contextTelemetry));
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onSchedulerUpdated = () => {
      handlers.onSchedulerUpdated?.();
    };
    const onSchedulerTriggered = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as SchedulerTriggeredEvent;
        if (data && data.taskId) {
          handlers.onSchedulerTriggered?.(data);
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onPluginOpenPane = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as PluginOpenPaneEvent;
        if (data && data.pluginId) {
          handlers.onPluginOpenPane?.(data);
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onRoomUpdated = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { room?: VirtualRoom };
        if (data?.room?.id) {
          handlers.onRoomUpdated?.(data.room);
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onRoomDeleted = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { roomId?: string };
        if (data?.roomId) {
          handlers.onRoomDeleted?.(data.roomId);
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onRoomMessagesUpdated = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { roomId?: string; room?: VirtualRoom };
        if (data?.roomId) {
          handlers.onRoomMessagesUpdated?.({ roomId: data.roomId, room: data.room });
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onPendingApprovalsSnapshot = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { pending?: PendingApprovalRequest[] };
        if (Array.isArray(data?.pending)) {
          handlers.onPendingApprovalsSnapshot?.(data.pending);
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onPermissionRequest = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { request?: PendingApprovalRequest };
        if (data?.request?.requestId) {
          handlers.onPermissionRequest?.(data.request);
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onPermissionResolved = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { requestId?: string; roomId?: string };
        if (data?.requestId) {
          handlers.onPermissionResolved?.({ requestId: data.requestId, roomId: data.roomId });
        }
      } catch {
        // Ignore malformed frame
      }
    };
    const onTrafficLightUpdated = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { trafficLight?: TrafficLightSnapshot };
        if (data?.trafficLight) {
          handlers.onTrafficLightUpdated?.(data.trafficLight);
        }
      } catch {
        // Ignore malformed frame
      }
    };
    es.addEventListener("turn_statuses_snapshot", onSnapshot as EventListener);
    es.addEventListener("turn_status", onTurnStatus as EventListener);
    es.addEventListener("scheduler_updated", onSchedulerUpdated as EventListener);
    es.addEventListener("scheduler_triggered", onSchedulerTriggered as EventListener);
    es.addEventListener("plugin_open_pane", onPluginOpenPane as EventListener);
    es.addEventListener("room_updated", onRoomUpdated as EventListener);
    es.addEventListener("room_deleted", onRoomDeleted as EventListener);
    es.addEventListener("room_messages_updated", onRoomMessagesUpdated as EventListener);
    es.addEventListener("pending_approvals_snapshot", onPendingApprovalsSnapshot as EventListener);
    es.addEventListener("permission_request", onPermissionRequest as EventListener);
    es.addEventListener("permission_resolved", onPermissionResolved as EventListener);
    es.addEventListener("traffic_light_updated", onTrafficLightUpdated as EventListener);
    return () => {
      es.removeEventListener("turn_statuses_snapshot", onSnapshot as EventListener);
      es.removeEventListener("turn_status", onTurnStatus as EventListener);
      es.removeEventListener("scheduler_updated", onSchedulerUpdated as EventListener);
      es.removeEventListener("scheduler_triggered", onSchedulerTriggered as EventListener);
      es.removeEventListener("plugin_open_pane", onPluginOpenPane as EventListener);
      es.removeEventListener("room_updated", onRoomUpdated as EventListener);
      es.removeEventListener("room_deleted", onRoomDeleted as EventListener);
      es.removeEventListener("room_messages_updated", onRoomMessagesUpdated as EventListener);
      es.removeEventListener("pending_approvals_snapshot", onPendingApprovalsSnapshot as EventListener);
      es.removeEventListener("permission_request", onPermissionRequest as EventListener);
      es.removeEventListener("permission_resolved", onPermissionResolved as EventListener);
      es.removeEventListener("traffic_light_updated", onTrafficLightUpdated as EventListener);
      es.close();
    };
  },

  getSquadState: () =>
    jsonFetch<{
      records: SquadDispatchRunRecord[];
      liveFlows: Record<string, SquadLiveFlowSnapshot>;
    }>("/api/squads/state"),

  subscribeSquadEvents: (handlers: {
    onSnapshot?: (ev: {
      records: SquadDispatchRunRecord[];
      liveFlows: Record<string, SquadLiveFlowSnapshot>;
    }) => void;
    onProgress?: (ev: { record: SquadDispatchRunRecord; room?: VirtualRoom }) => void;
    onLiveFlow?: (ev: { groupRoomId: string; snapshot: SquadLiveFlowSnapshot | null }) => void;
    onMessagesUpdated?: (ev: { groupRoomId: string; room?: VirtualRoom }) => void;
    onNotice?: (ev: { roomId?: string; message: string }) => void;
  }): (() => void) => {
    if (typeof EventSource === "undefined") {
      return () => {};
    }
    const es = new EventSource("/api/squads/events");
    const onSnapshot = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as {
          records?: SquadDispatchRunRecord[];
          liveFlows?: Record<string, SquadLiveFlowSnapshot>;
        };
        handlers.onSnapshot?.({
          records: Array.isArray(data.records) ? data.records : [],
          liveFlows: data.liveFlows && typeof data.liveFlows === "object" ? data.liveFlows : {},
        });
      } catch {
        // ignore malformed frame
      }
    };
    const onProgress = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as {
          record?: SquadDispatchRunRecord;
          room?: VirtualRoom;
        };
        if (data?.record) {
          handlers.onProgress?.({ record: data.record, room: data.room });
        }
      } catch {
        // ignore
      }
    };
    const onLiveFlow = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as {
          groupRoomId?: string;
          snapshot?: SquadLiveFlowSnapshot | null;
        };
        if (data?.groupRoomId) {
          handlers.onLiveFlow?.({
            groupRoomId: data.groupRoomId,
            snapshot: data.snapshot ?? null,
          });
        }
      } catch {
        // ignore
      }
    };
    const onMessagesUpdated = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { groupRoomId?: string; room?: VirtualRoom };
        if (data?.groupRoomId) {
          handlers.onMessagesUpdated?.({ groupRoomId: data.groupRoomId, room: data.room });
        }
      } catch {
        // ignore
      }
    };
    const onNotice = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { roomId?: string; message?: string };
        if (data?.message) {
          handlers.onNotice?.({ roomId: data.roomId, message: data.message });
        }
      } catch {
        // ignore
      }
    };
    es.addEventListener("squad_snapshot", onSnapshot as EventListener);
    es.addEventListener("squad_progress", onProgress as EventListener);
    es.addEventListener("squad_live_flow", onLiveFlow as EventListener);
    es.addEventListener("squad_messages_updated", onMessagesUpdated as EventListener);
    es.addEventListener("squad_notice", onNotice as EventListener);
    return () => {
      es.removeEventListener("squad_snapshot", onSnapshot as EventListener);
      es.removeEventListener("squad_progress", onProgress as EventListener);
      es.removeEventListener("squad_live_flow", onLiveFlow as EventListener);
      es.removeEventListener("squad_messages_updated", onMessagesUpdated as EventListener);
      es.removeEventListener("squad_notice", onNotice as EventListener);
      es.close();
    };
  },

  executeSquadDispatch: (payload: {
    recordKey: string;
    sourceRoomId: string;
    originalUserMessage?: string;
    hadEarlierDirectHistory?: boolean;
    priorDirectExcerpts?: GroupOriginExcerpt[];
    plan: SquadPlanSpec;
    selectedDelegates: SquadDelegateSpec[];
    selectedRemovals?: SquadRemoveSpec[];
    locale?: "en" | "zh-CN";
  }) =>
    jsonFetch<{
      groupRoom: VirtualRoom;
      record: SquadDispatchRunRecord;
      rooms: VirtualRoom[];
      personas: Persona[];
    }>("/api/squads/execute", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  resumeSquadFlow: (payload: {
    recordKey: string;
    mode: "with_latest" | "skip_current";
    locale?: "en" | "zh-CN";
  }) =>
    jsonFetch<{
      groupRoom: VirtualRoom;
      record: SquadDispatchRunRecord;
      rooms: VirtualRoom[];
      personas: Persona[];
    }>("/api/squads/resume", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  stopSquadFlow: (payload: {
    roomId: string;
    source: "group" | "member";
    reason?: string;
    keepUserMessage?: boolean;
    wait?: boolean;
    followUpText?: string;
    locale?: "en" | "zh-CN";
  }) =>
    jsonFetch<{
      stopped: boolean;
      groupRoomId: string | null;
      abortedBackendRoomId: string | null;
      record: SquadDispatchRunRecord | null;
      rooms: VirtualRoom[];
    }>("/api/squads/stop", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  abandonSquadFlow: (groupRoomId: string, locale?: "en" | "zh-CN") =>
    jsonFetch<{ ok: boolean; rooms: VirtualRoom[] }>("/api/squads/abandon", {
      method: "POST",
      body: JSON.stringify({ groupRoomId, locale }),
    }),

  recordSquadFollowUp: (groupRoomId: string, text: string) =>
    jsonFetch<{ room: VirtualRoom | null; rooms: VirtualRoom[] }>("/api/squads/follow-up", {
      method: "POST",
      body: JSON.stringify({ groupRoomId, text }),
    }),

  attachActiveTurnStream: (
    roomId: string,
    handlers: StreamHandlers,
    signal?: AbortSignal,
  ) =>
    consumeSseStream(`/api/rooms/${roomId}/active-turn/stream`, null, handlers, signal),

  abortRun: (runId: string) =>
    jsonFetch<{ ok: boolean; aborted: boolean; runId: string; roomId: string | null }>(
      `/api/runs/${encodeURIComponent(runId)}/abort`,
      {
        method: "POST",
      },
    ),

  abortRoomTurn: (
    roomId: string,
    options?: { reason?: string; keepUserMessage?: boolean; wait?: boolean },
  ) =>
    jsonFetch<{ ok: boolean; aborted: boolean; settled?: boolean; roomId: string }>(
      `/api/rooms/${roomId}/abort`,
      {
        method: "POST",
        ...(options ? { body: JSON.stringify(options) } : {}),
      },
    ),

  previewRewind: (roomId: string, messageId: string, mode: RewindMode = "before") => {
    const qs = new URLSearchParams({ messageId, mode });
    return jsonFetch<{ preview: RewindPreviewResult }>(
      `/api/rooms/${roomId}/rewind/preview?${qs.toString()}`,
    );
  },

  rewindToMessage: (
    roomId: string,
    messageId: string,
    mode: RewindMode = "after",
    revertPaths?: string[],
  ) =>
    jsonFetch<{ rewind: RewindResult; segment: SegmentResponse; rooms: VirtualRoom[] }>(
      `/api/rooms/${roomId}/rewind`,
      {
        method: "POST",
        body: JSON.stringify({
          messageId,
          mode,
          ...(revertPaths && revertPaths.length > 0 ? { revertPaths } : {}),
        }),
      },
    ),

  undoRewind: (roomId: string, rewindId?: string) =>
    jsonFetch<{ undo: UndoRewindResult; segment: SegmentResponse; rooms: VirtualRoom[] }>(
      `/api/rooms/${roomId}/rewind/undo`,
      {
        method: "POST",
        body: JSON.stringify({ rewindId }),
      },
    ),

  listTraces: (signal?: AbortSignal) =>
    jsonFetch<{ traces: TurnTrace[]; toolErrors?: ToolErrorLogEntry[] }>(
      "/api/diagnostics/traces",
      { signal },
    ),
  clearTraces: () => jsonFetch<{ ok: boolean }>("/api/diagnostics/traces", { method: "DELETE" }),

  forceRollover: (roomId: string) =>
    jsonFetch<{ rollover: RolloverEvent; room: VirtualRoom; segment: SegmentResponse }>(
      `/api/rooms/${roomId}/rollover`,
      { method: "POST", body: JSON.stringify({ reason: "用户手动触发无感切段" }) },
    ),

  addPersonaToRoom: (
    roomId: string,
    payload: { name: string; role: string; bio?: string; systemPrompt: string; avatar?: string },
  ) =>
    jsonFetch<{ persona: Persona; room: VirtualRoom; rooms: VirtualRoom[]; personas: Persona[] }>(
      `/api/rooms/${roomId}/personas`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  setActivePersona: (roomId: string, personaId: string) =>
    jsonFetch<{ room: VirtualRoom }>(`/api/rooms/${roomId}/active-persona`, {
      method: "POST",
      body: JSON.stringify({ personaId }),
    }),

  searchHistory: (roomId: string, q: string) =>
    jsonFetch<{ hits: ChatMessage[]; parsed?: ParsedChatSearchQuery }>(
      `/api/rooms/${roomId}/search?q=${encodeURIComponent(q)}`,
    ),

  searchGlobalMessages: (
    q: string,
    opts?: { roomId?: string; limitRooms?: number; maxHitsPerRoom?: number },
  ) => {
    const params = new URLSearchParams({ q });
    if (opts?.roomId) params.set("roomId", opts.roomId);
    if (opts?.limitRooms) params.set("limitRooms", String(opts.limitRooms));
    if (opts?.maxHitsPerRoom) params.set("maxHitsPerRoom", String(opts.maxHitsPerRoom));
    return jsonFetch<GlobalMessageSearchResult>(`/api/search/messages?${params.toString()}`);
  },

  listTrails: (signal?: AbortSignal) =>
    jsonFetch<{ trails: TrailEntry[] }>("/api/trails", { signal }),
  appendTrail: (payload: {
    sign: TrailSign;
    target: string;
    note: string;
    until?: string;
    req?: string[];
    targetHub?: boolean;
  }) =>
    jsonFetch<{ entry: TrailEntry; trails: TrailEntry[] }>("/api/trails", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  updateLlmConfig: (payload: {
    mode: LlmProviderMode;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    roomId?: string;
    /** Thinking effort level (none/minimal/low/medium/high/xhigh/max/ultra/...); `null` clears it. */
    effort?: string | null;
  }) =>
    jsonFetch<{
      ok?: boolean;
      applied?: boolean;
      warning?: string | null;
      llm: HealthInfo["llm"];
      modules?: ProviderModulePublicState[];
      providers?: HealthInfo["providers"];
      detectedClis?: DetectedCliRuntime[];
      room?: VirtualRoom;
    }>("/api/config/llm", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  /** Dynamic model / effort catalog (raw payload; parse with `parseLlmCatalog`). */
  getLlmCatalog: (options?: { refresh?: boolean }) =>
    jsonFetch<unknown>(`/api/llm/catalog${options?.refresh ? "?refresh=1" : ""}`),

  /** Cached subscription quota & balance snapshot (raw payload; parse with `parseQuotaSnapshot`). */
  getQuotas: () => jsonFetch<unknown>("/api/quotas"),

  /** Trigger a read-only quota refresh; the server coalesces concurrent calls (single-flight). */
  refreshQuotas: () => jsonFetch<unknown>("/api/quotas/refresh", { method: "POST", body: "{}" }),

  /** Cached or initial zero-cost exit connectivity & region snapshot (parse with `parseConnectivitySnapshot`). */
  getConnectivity: async (): Promise<unknown> => {
    const res = await fetch("/api/connectivity", {
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
    });
    if (!res.ok) {
      return throwConnectivityHttpError(res);
    }
    return parseConnectivityJsonOk(res);
  },

  /** Trigger an active zero-cost connectivity re-check (single-flight + cooldown aware). */
  refreshConnectivity: async (): Promise<{ payload: unknown; cooldown: boolean; retryAfterMs: number | null }> => {
    const res = await fetch("/api/connectivity/refresh", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (res.status === 429) {
      const text = await res.text();
      const parsed = safeParseJsonObject(text);
      const retryHeader = res.headers.get("Retry-After");
      const headerSec = retryHeader && /^\d+(\.\d+)?$/.test(retryHeader.trim()) ? Number(retryHeader.trim()) : null;
      const bodyMs =
        typeof parsed?.retryAfterMs === "number"
          ? parsed.retryAfterMs
          : typeof parsed?.cooldownRemainingMs === "number"
            ? parsed.cooldownRemainingMs
            : typeof parsed?.retryAfter === "number"
              ? parsed.retryAfter * 1000
              : null;
      const retryAfterMs =
        bodyMs !== null && Number.isFinite(bodyMs) && bodyMs > 0
          ? Math.round(bodyMs)
          : headerSec !== null && Number.isFinite(headerSec) && headerSec > 0
            ? Math.round(headerSec * 1000)
            : null;
      return { payload: parsed?.snapshot ?? parsed, cooldown: true, retryAfterMs };
    }
    if (!res.ok) {
      return throwConnectivityHttpError(res);
    }
    const payload = await parseConnectivityJsonOk(res);
    const record = payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
    const retryAfterMs =
      typeof record?.cooldownRemainingMs === "number" && record.cooldownRemainingMs > 0
        ? Math.round(record.cooldownRemainingMs)
        : typeof record?.retryAfterMs === "number" && record.retryAfterMs > 0
          ? Math.round(record.retryAfterMs)
          : null;
    const cooldown = record?.cooldown === true || record?.throttled === true || retryAfterMs !== null;
    return { payload, cooldown, retryAfterMs };
  },

  /** Redeem one subscription reset card via Magpie and return the updated quota snapshot. */
  useQuotaResetCard: (payload: { targetKey: string; cardIndex?: number }) =>
    jsonFetch<{ ok: boolean; message?: string; snapshot?: unknown }>("/api/quotas/reset", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  updateProviderModule: (
    id: LlmProviderMode,
    payload: {
      enabled?: boolean;
      defaultModel?: string;
      baseUrl?: string;
      apiKey?: string;
      models?: string[];
    },
  ) =>
    jsonFetch<{
      ok: boolean;
      applied: boolean;
      warning: string | null;
      notice?: string | null;
      serviceAction?: "started" | "stopped_managed" | "already_stopped" | "external_kept" | null;
      autoActivatedFallback?: LlmProviderMode | null;
      module: ProviderModulePublicState | null;
      llm: HealthInfo["llm"];
      modules: ProviderModulePublicState[];
      providers?: HealthInfo["providers"];
      detectedClis?: DetectedCliRuntime[];
    }>(`/api/config/llm/modules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  pullOllamaModelStream: async (
    payload: { model: string; autoSelect?: boolean; activateAsDefault?: boolean },
    handlers: {
      onProgress?: (ev: {
        model: string;
        status: string;
        percent: number;
        completedBytes?: number;
        totalBytes?: number;
      }) => void;
      onDone?: (ev: {
        model: string;
        llm: HealthInfo["llm"];
        modules: ProviderModulePublicState[];
      }) => void | Promise<void>;
      onError?: (message: string) => void;
    },
    signal?: AbortSignal,
  ) => {
    await consumeRawSseStream(
      "/api/ollama/pull",
      payload,
      async (ev) => {
        if (ev.type === "progress") {
          handlers.onProgress?.({
            model: String(ev.model || payload.model),
            status: String(ev.status || ""),
            percent: Number(ev.percent) || 0,
            completedBytes: typeof ev.completedBytes === "number" ? ev.completedBytes : undefined,
            totalBytes: typeof ev.totalBytes === "number" ? ev.totalBytes : undefined,
          });
        } else if (ev.type === "done") {
          await handlers.onDone?.({
            model: String(ev.model || payload.model),
            llm: ev.llm,
            modules: Array.isArray(ev.modules) ? ev.modules : [],
          });
        } else if (ev.type === "error") {
          handlers.onError?.(String(ev.message || "Ollama pull failed"));
        }
      },
      signal,
    );
  },

  setFallbackModule: (moduleId: LlmProviderMode | null) =>
    jsonFetch<{
      ok: boolean;
      applied: boolean;
      warning: string | null;
      fallback: FallbackPolicyStatus;
      llm: HealthInfo["llm"];
      modules: ProviderModulePublicState[];
      providers?: HealthInfo["providers"];
      detectedClis?: DetectedCliRuntime[];
    }>("/api/config/llm/fallback", {
      method: "PUT",
      body: JSON.stringify({ moduleId }),
    }),

  evaluateLlmChannels: (timeoutMs?: number) =>
    jsonFetch<{
      ok: boolean;
      channels: ChannelHealthStatus[];
      evaluatedAt: string;
      llm: HealthInfo["llm"];
      modules: ProviderModulePublicState[];
    }>("/api/config/llm/evaluate", {
      method: "POST",
      body: JSON.stringify(typeof timeoutMs === "number" ? { timeoutMs } : {}),
    }),

  getTokenOptimizationSummary: (days = 14, baseline: TokenBenchmarkId = "standard") =>
    jsonFetch<TokenOptimizationSummaryResponse>(
      `/api/token-optimization/summary?days=${encodeURIComponent(String(days))}&baseline=${encodeURIComponent(baseline)}`,
    ),

  updateContextConfig: (
    payload: Partial<ContextStrategyConfig> & {
      modelTokenOverride?: {
        key?: string;
        provider?: string;
        model?: string;
        softTokenLimit: number | null;
        source?: "calibrated" | "manual";
        note?: string;
      };
    },
  ) =>
    jsonFetch<{
      context: ContextStrategyConfig;
      tokenOptimization?: ActiveTokenOptimizationState;
      hub?: SopHubSnapshot;
      defaultWorkDir?: string;
    }>(
      "/api/config/context",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  openTokenCalibrator: (locale?: string) =>
    jsonFetch<{
      ok: boolean;
      room: VirtualRoom;
      rooms: VirtualRoom[];
      personas: Persona[];
      prompt: string;
      tokenOptimization: ActiveTokenOptimizationState;
    }>("/api/token-optimization/open-calibrator", {
      method: "POST",
      body: JSON.stringify({ locale }),
    }),

  listProviders: () =>
    jsonFetch<{
      providers: Array<ProviderPluginDescriptor & { active: boolean }>;
      activeMode: string;
    }>("/api/providers"),

  getAuthPolicy: () =>
    jsonFetch<{
      policy: GovernanceHarnessAuthPolicy;
      managers?: Array<{
        roomId: string;
        name: string;
        role: string;
        avatar?: string;
        orchestrate: ManagerDispatchMode;
        dispatchesToday: number;
        dailyOverrideActive: boolean;
      }>;
      pending: PendingApprovalRequest[];
      audit: AuthAuditEntry[];
      platform: string;
    }>("/api/auth/policy"),

  updateAuthPolicy: (
    patch: Omit<Partial<HarnessAuthPolicy>, "governance"> & {
      governance?: Partial<GovernanceWorkspaceConfig>;
      applyPresetOnly?: PermissionProfilePreset;
    },
  ) =>
    jsonFetch<{
      policy: GovernanceHarnessAuthPolicy;
      managers?: Array<{
        roomId: string;
        name: string;
        role: string;
        avatar?: string;
        orchestrate: ManagerDispatchMode;
        dispatchesToday: number;
        dailyOverrideActive: boolean;
      }>;
      pending: PendingApprovalRequest[];
      audit: AuthAuditEntry[];
    }>("/api/auth/policy", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  addAllowedDirectory: (dirPath: string) =>
    jsonFetch<{ policy: HarnessAuthPolicy }>("/api/auth/directories", {
      method: "POST",
      body: JSON.stringify({ path: dirPath }),
    }),

  removeAllowedDirectory: (dirPath: string) =>
    jsonFetch<{ policy: HarnessAuthPolicy }>("/api/auth/directories", {
      method: "DELETE",
      body: JSON.stringify({ path: dirPath }),
    }),

  getRoomAuth: (roomId: string) =>
    jsonFetch<RoomAuthResponse>(`/api/rooms/${encodeURIComponent(roomId)}/auth`),

  updateRoomAuth: (
    roomId: string,
    patch: {
      preset?: RoomAuthPreset;
      capabilities?: Partial<Record<RoomAuthCapability, RoomAuthAction | null>>;
      allowedDirectories?: string[];
      addDirectory?: string;
      removeDirectory?: string;
      autoBindFocusDir?: boolean;
      clearSessionGrants?: boolean;
      removeSessionGrant?: string;
      reset?: boolean;
    },
  ) =>
    jsonFetch<RoomAuthResponse>(`/api/rooms/${encodeURIComponent(roomId)}/auth`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  addRoomAuthDirectory: (roomId: string, dirPath: string) =>
    jsonFetch<{ room: VirtualRoom; snapshot: RoomAuthSnapshot }>(
      `/api/rooms/${encodeURIComponent(roomId)}/auth/directories`,
      {
        method: "POST",
        body: JSON.stringify({ path: dirPath }),
      },
    ),

  removeRoomAuthDirectory: (roomId: string, dirPath: string) =>
    jsonFetch<{ room: VirtualRoom; snapshot: RoomAuthSnapshot }>(
      `/api/rooms/${encodeURIComponent(roomId)}/auth/directories`,
      {
        method: "DELETE",
        body: JSON.stringify({ path: dirPath }),
      },
    ),

  listPendingApprovals: (roomId?: string) =>
    jsonFetch<{ pending: PendingApprovalRequest[] }>(
      `/api/auth/pending${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""}`,
    ),

  resolvePendingApproval: (requestId: string, decision: ApprovalDecision) =>
    jsonFetch<{
      ok: boolean;
      requestId: string;
      decision: ApprovalDecision;
      policy: HarnessAuthPolicy;
      pending: PendingApprovalRequest[];
      room?: VirtualRoom;
      roomAuth?: RoomAuthSnapshot;
    }>(`/api/auth/pending/${encodeURIComponent(requestId)}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),

  getPiCapabilities: () =>
    jsonFetch<{
      capabilities: PiCapabilitiesSnapshot;
      engineMode: string;
      model: string;
    }>("/api/pi/capabilities"),

  getArtifactMeta: (filePath: string) =>
    jsonFetch<{ artifact: ArtifactMeta }>(
      `/api/artifacts/meta?path=${encodeURIComponent(filePath)}`,
    ),

  revealArtifact: (filePath: string) =>
    jsonFetch<{ ok: boolean; revealedPath: string; openedParentFallback?: boolean }>(
      "/api/artifacts/reveal",
      {
        method: "POST",
        body: JSON.stringify({ path: filePath }),
      },
    ),

  listSchedules: (roomId?: string) =>
    jsonFetch<{ tasks: ScheduledTask[] }>(
      `/api/schedules${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""}`,
    ),

  createSchedule: (payload: {
    title?: string;
    mode?: ScheduledTaskMode;
    roomId: string;
    personaId?: string;
    personaName?: string;
    personaAvatar?: string;
    prompt: string;
    kind: ScheduledTaskKind;
    runAt?: string;
    delaySeconds?: number;
    intervalSeconds?: number;
    cronExpr?: string;
    maxRuns?: number | null;
  }) =>
    jsonFetch<{ task: ScheduledTask }>("/api/schedules", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  updateSchedule: (
    id: string,
    patch: {
      title?: string;
      mode?: ScheduledTaskMode;
      roomId?: string;
      personaId?: string;
      personaName?: string;
      personaAvatar?: string;
      prompt?: string;
      kind?: ScheduledTaskKind;
      runAt?: string;
      delaySeconds?: number;
      intervalSeconds?: number;
      cronExpr?: string;
      status?: ScheduledTaskStatus;
      maxRuns?: number | null;
      viewed?: boolean;
      viewedAt?: string | null;
    },
  ) =>
    jsonFetch<{ task: ScheduledTask }>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  runScheduleNow: (id: string) =>
    jsonFetch<{ started: boolean; task: ScheduledTask; reason?: string }>(
      `/api/schedules/${encodeURIComponent(id)}/run`,
      { method: "POST" },
    ),

  deleteSchedule: (id: string) =>
    jsonFetch<{ ok: boolean; id: string }>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  clearCompletedSchedules: (mode?: ScheduledTaskMode) =>
    jsonFetch<{ ok: boolean; removed: number }>(
      `/api/schedules/completed${mode ? `?mode=${encodeURIComponent(mode)}` : ""}`,
      {
        method: "DELETE",
      },
    ),

  runAutoBootstrapStream: (
    options: {
      allowAutoInstall?: boolean;
      preserveActiveMode?: boolean;
      lang?: "zh" | "en";
    },
    handlers: {
      onProgress?: (ev: { percent: number; stage: string; message: string }) => void;
      onLog?: (ev: {
        level: "cmd" | "info" | "ok" | "warn" | "error";
        tag: string;
        text: string;
        ts: number;
      }) => void;
      onNode?: (ev: {
        nodeId: "cli" | "ninerouter" | "zengate" | "ollama";
        status: "pending" | "checking" | "installing" | "ready" | "skipped" | "error";
        detail: string;
        modelsCount?: number;
      }) => void;
      onDone?: (summary: {
        ready: boolean;
        activeMode: LlmProviderMode;
        activeModel: string;
        enabledModules: LlmProviderMode[];
        detectedClis: Array<{ id: LlmProviderMode; label: string; version?: string }>;
        freeFallbackChain: Array<"ninerouter" | "zengate">;
        fallbackModule: LlmProviderMode | null;
        installedNineRouterNow: boolean;
        durationMs: number;
      }) => void;
      onSnapshot?: (ev: Record<string, any>) => void | Promise<void>;
      onError?: (message: string) => void;
    },
    signal?: AbortSignal,
  ) =>
    consumeRawSseStream(
      "/api/setup/auto-bootstrap",
      options,
      async (ev) => {
        if (ev.type === "progress") {
          handlers.onProgress?.({
            percent: Number(ev.percent) || 0,
            stage: String(ev.stage || ""),
            message: String(ev.message || ""),
          });
        } else if (ev.type === "log") {
          handlers.onLog?.({
            level: (ev.level || "info") as "cmd" | "info" | "ok" | "warn" | "error",
            tag: String(ev.tag || "INFO"),
            text: String(ev.text || ""),
            ts: Number(ev.ts) || Date.now(),
          });
        } else if (ev.type === "node") {
          handlers.onNode?.({
            nodeId: ev.nodeId,
            status: ev.status,
            detail: String(ev.detail || ""),
            modelsCount: typeof ev.modelsCount === "number" ? ev.modelsCount : undefined,
          });
        } else if (ev.type === "done" && ev.summary) {
          handlers.onDone?.(ev.summary);
        } else if (ev.type === "snapshot") {
          await handlers.onSnapshot?.(ev);
        } else if (ev.type === "error") {
          handlers.onError?.(String(ev.message || "自动配置失败"));
        }
      },
      signal,
    ),

  getCoreCapabilitiesStatus: (probe = false) =>
    jsonFetch<{ ok: boolean; status: CoreCapabilitiesStatusSnapshot }>(
      `/api/capabilities/status${probe ? "?probe=1" : ""}`,
    ),

  toggleCoreCapability: (id: "desktop-control" | "browser-control", enabled: boolean) =>
    jsonFetch<{ ok: boolean; status: CoreCapabilitiesStatusSnapshot; error?: string }>(
      "/api/capabilities/toggle",
      {
        method: "POST",
        body: JSON.stringify({ id, enabled }),
      },
    ),

  prepareAgentLimbExtension: (reveal = false) =>
    jsonFetch<PrepareExtensionResult>("/api/capabilities/agentlimb/prepare-extension", {
      method: "POST",
      body: JSON.stringify({ reveal }),
    }),

  getIosSimulatorStatus: (probe = false) =>
    jsonFetch<{ ok: boolean; status: IosSimulatorPluginStatus }>(
      `/api/plugins/ios-simulator/status${probe ? "?probe=1" : ""}`,
    ),

  installIosSimulatorPlugin: (opts?: {
    repoUrl?: string;
    enableAfter?: boolean;
    updateIfExists?: boolean;
  }) =>
    jsonFetch<{ ok: boolean; status: IosSimulatorPluginStatus; error?: string }>(
      "/api/plugins/ios-simulator/install",
      {
        method: "POST",
        body: JSON.stringify(opts || {}),
      },
    ),

  toggleIosSimulatorPlugin: (patch: {
    enabled?: boolean;
    autoShutdownOnTabClose?: boolean;
  }) =>
    jsonFetch<{ ok: boolean; status: IosSimulatorPluginStatus; error?: string }>(
      "/api/plugins/ios-simulator/toggle",
      {
        method: "POST",
        body: JSON.stringify(patch),
      },
    ),

  uninstallIosSimulatorPlugin: () =>
    jsonFetch<{ ok: boolean; status: IosSimulatorPluginStatus }>(
      "/api/plugins/ios-simulator/uninstall",
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),

  startIosSimulatorPlugin: () =>
    jsonFetch<{
      ok: boolean;
      port?: number;
      pid?: number;
      status: IosSimulatorPluginStatus;
      error?: string;
    }>("/api/plugins/ios-simulator/start", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  sleepIosSimulatorPlugin: () =>
    jsonFetch<{ ok: boolean }>("/api/plugins/ios-simulator/sleep", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  notifyIosSimulatorTabClosed: () =>
    jsonFetch<{
      ok: boolean;
      vmShutdown: boolean;
      skippedExternalLease: boolean;
      serverStopped: boolean;
      status: IosSimulatorPluginStatus;
    }>("/api/plugins/ios-simulator/tab-closed", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  getLanStatus: () => jsonFetch<LanAccessStatus>("/api/lan/status"),

  updateLanConfig: (patch: {
    enabled?: boolean;
    sleepGuardMode?: LanSleepGuardMode;
    sleepGuardIdleMinutes?: number;
    customRemoteUrl?: string;
  }) =>
    jsonFetch<LanAccessStatus>("/api/lan/config", {
      method: "POST",
      body: JSON.stringify(patch),
    }),

  rotateLanPasscode: () =>
    jsonFetch<LanAccessStatus>("/api/lan/rotate", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  loginLan: (payload: { passcode?: string; pairToken?: string }) =>
    jsonFetch<{ ok: boolean; authenticated: boolean }>("/api/lan/login", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  logoutLan: () =>
    jsonFetch<{ ok: boolean }>("/api/lan/logout", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  // ==================== Native Multi-Stage Workflow Runner ====================

  getWorkflowProfiles: () =>
    jsonFetch<{ profiles: WorkflowProfilesFile }>("/api/workflows/profiles"),

  listWorkflowRuns: (projectRoomId?: string) => {
    const qs = projectRoomId ? `?projectRoomId=${encodeURIComponent(projectRoomId)}` : "";
    return jsonFetch<{ revision: number; runs: WorkflowRunView[] }>(`/api/workflows/runs${qs}`);
  },

  getWorkflowRun: (runId: string) =>
    jsonFetch<{ run: WorkflowRunView }>(`/api/workflows/runs/${encodeURIComponent(runId)}`),

  startWorkflowRun: (payload: {
    projectRoomId: string;
    projectRoot: string;
    task: string;
    title?: string;
    constraints?: string;
    proposalId?: string;
    profile?: string;
    useWorktree?: boolean;
    baseRef?: string;
    maxRounds?: number;
    gateMode?: "bot-auto" | "human";
    maxBotAutoGateRounds?: number;
    maxBotAutoHandoffRetries?: number;
    maxBotAutoLongTaskContinues?: number;
    maxBotAutoHostReReviews?: number;
    repairParallelMode?: WorkflowRepairParallelMode;
    sharedContractPaths?: string[];
    botInterventionAfterRound?: number;
    maxBotInterventions?: number;
    maxTotalRepairRounds?: number;
    maxConsecutiveStagnantBotInterventions?: number;
    skillMode?: "replace" | "append";
    skills?: Record<string, string[] | { available?: string[]; required?: string[] }>;
    skipFrontend?: boolean;
    skipBackend?: boolean;
    hostAccess?: boolean;
    extraAllowedDirectories?: string[];
    reviewLoopbackUrls?: string[];
  }) =>
    jsonFetch<{ run: WorkflowRunView; rooms?: VirtualRoom[] }>("/api/workflows/runs", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  answerWorkflowGate: (
    runId: string,
    payload: {
      gateId: string;
      choice: WorkflowGateChoice | "re-review" | "escalate";
      decidedBy?: WorkflowGateDecidedBy;
      reason?: string;
      switchModel?: WorkflowModelCandidate;
      interventionEdits?: WorkflowInterventionEdit[];
      interventionTests?: WorkflowInterventionTests;
    },
  ) =>
    jsonFetch<WorkflowGateAnswerResponse>(
      `/api/workflows/runs/${encodeURIComponent(runId)}/gate`,
      {
        method: "POST",
        body: JSON.stringify({ decidedBy: "human", ...payload }),
      },
    ),

  pauseWorkflowRun: (runId: string, reason?: string) =>
    jsonFetch<{ ok: boolean; statusCode?: number; message: string; run?: WorkflowRunState }>(
      `/api/workflows/runs/${encodeURIComponent(runId)}/pause`,
      {
        method: "POST",
        body: JSON.stringify(reason ? { reason } : {}),
      },
    ),

  resumeWorkflowRun: (runId: string) =>
    jsonFetch<{ ok: boolean; message: string; run?: WorkflowRunState }>(
      `/api/workflows/runs/${encodeURIComponent(runId)}/resume`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),

  stopWorkflowRun: (runId: string, reason?: string) =>
    jsonFetch<{ ok: boolean; message: string; run?: WorkflowRunState; rooms?: VirtualRoom[] }>(
      `/api/workflows/runs/${encodeURIComponent(runId)}/stop`,
      {
        method: "POST",
        body: JSON.stringify({ reason }),
      },
    ),

  finalizeWorkflowRun: (
    runId: string,
    payload: WorkflowFinalizePayload,
    options?: { signal?: AbortSignal },
  ) =>
    jsonFetch<{
      ok: boolean;
      statusCode?: number;
      code?: string;
      confirmationId?: string;
      message: string;
      requiresConfirmation?: boolean;
      warnings?: string[];
      run?: WorkflowRunState;
      rooms?: VirtualRoom[];
    }>(`/api/workflows/runs/${encodeURIComponent(runId)}/finalize`, {
      method: "POST",
      signal: options?.signal,
      body: JSON.stringify(payload),
    }),

  probeWorkflowLongTasks: (runId: string) =>
    jsonFetch<{
      ok: boolean;
      statusCode: number;
      tasks: WorkflowLongTaskRecord[];
      run?: WorkflowRunView;
    }>(`/api/workflows/runs/${encodeURIComponent(runId)}/longtasks`),

  listWorkflowWorktrees: (
    projectRoot?: string,
    options?: { signal?: AbortSignal },
  ) => {
    const qs = projectRoot ? `?projectRoot=${encodeURIComponent(projectRoot)}` : "";
    return jsonFetch<WorktreeOverviewResponse>(`/api/workflows/worktrees${qs}`, {
      signal: options?.signal,
    });
  },

  getRunWorktrees: (
    runId: string,
    options?: { signal?: AbortSignal },
  ) =>
    jsonFetch<RunWorktreesResponse>(
      `/api/workflows/runs/${encodeURIComponent(runId)}/worktrees`,
      { signal: options?.signal },
    ),

  getWorktreeDiff: (
    runId: string,
    role: WorktreeRole,
    file?: string | null,
    options?: { signal?: AbortSignal },
  ) => {
    const qs = file ? `?file=${encodeURIComponent(file)}` : "";
    return jsonFetch<WorktreeDiffResponse>(
      `/api/workflows/runs/${encodeURIComponent(runId)}/worktrees/${encodeURIComponent(role)}/diff${qs}`,
      { signal: options?.signal },
    );
  },

  cleanupOrphanWorktree: (payload: {
    projectRoot: string;
    targetPath: string;
    force?: boolean;
    confirmationId?: string;
  }, options?: { signal?: AbortSignal }) =>
    jsonFetch<WorktreeOrphanCleanupResponse>("/api/workflows/worktrees/cleanup-orphan", {
      method: "POST",
      signal: options?.signal,
      body: JSON.stringify({
        projectRoot: payload.projectRoot,
        targetPath: payload.targetPath,
        force: payload.force === true,
        confirmationId: payload.confirmationId,
      }),
    }),

  cleanupEmptyWorktreeDirs: (
    payload: { projectRoot: string },
    options?: { signal?: AbortSignal },
  ) =>
    jsonFetch<WorktreeEmptyDirsCleanupResponse>(
      "/api/workflows/worktrees/cleanup-empty-dirs",
      {
        method: "POST",
        signal: options?.signal,
        body: JSON.stringify({
          projectRoot: payload.projectRoot,
        }),
      },
    ),

  subscribeWorkflowEvents: (
    handlers: {
      onEvent?: (ev: WorkflowStreamEventCompat) => void;
    },
    projectRoomId?: string,
  ): (() => void) => {
    if (typeof EventSource === "undefined") {
      return () => {};
    }
    const qs = projectRoomId ? `?projectRoomId=${encodeURIComponent(projectRoomId)}` : "";
    const es = new EventSource(`/api/workflows/events${qs}`);
    const eventTypes: Array<WorkflowStreamEventCompat["type"]> = [
      "workflow_snapshot",
      "workflow_run_updated",
      "workflow_delivery_updated",
      "workflow_stage_live",
      "workflow_review_recorded",
      "workflow_gate_opened",
      "workflow_gate_resolved",
      "workflow_terminal",
    ];
    const listener = (e: MessageEvent) => {
      try {
        const parsed = JSON.parse(e.data) as WorkflowStreamEventCompat;
        if (parsed && parsed.type) {
          handlers.onEvent?.(parsed);
        }
      } catch {
        // ignore malformed SSE frame
      }
    };
    for (const type of eventTypes) {
      es.addEventListener(type, listener as EventListener);
    }
    return () => {
      for (const type of eventTypes) {
        es.removeEventListener(type, listener as EventListener);
      }
      es.close();
    };
  },
};
