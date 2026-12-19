export type AppLocale = "en" | "zh-CN";

export type TrailSign = "+" | "-" | "x" | "~" | "!";

export interface TrailEntry {
  sign: TrailSign;
  target: string;
  note: string;
  timestamp: string;
  until?: string;
  req?: string[];
  score?: number;
  status?: string;
  bucket?: "inhibited" | "cooling" | "check_req" | "active" | "faded";
  source?: "hub" | "local";
}

export interface Persona {
  id: string;
  name: string;
  avatar: string;
  role: string;
  bio?: string;
  systemPrompt: string;
  accentColor: string;
  /** False while freshly drafted & waiting for first substantive topic; locked true once emerged or edited. */
  profileInitialized?: boolean;
  /** WeChat-style Contact Registration flag: false for ephemeral group delegates until explicitly added to Contacts. */
  inContacts?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface LogicalAsset {
  id: string;
  label: string;
  location: string;
  kind: "file" | "folder" | "url" | "note";
  addedAt: string;
}

export interface SopStep {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done" | "blocked";
}

export interface SopRunState {
  activeSopName: string;
  goal: string;
  status: "idle" | "running" | "waiting_approval" | "done";
  currentStep: string;
  steps: SopStep[];
  lastDecision: string;
  updatedAt: string;
}

export type TaskPlanStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface TaskPlanStep {
  id: string;
  title: string;
  status: TaskPlanStepStatus;
}

export type InteractiveQuestionKind = "single" | "multi" | "confirm";

export interface InteractiveQuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  confirmValue?: "yes" | "no";
}

export interface InteractiveQuestion {
  id: string;
  header?: string;
  question: string;
  kind: InteractiveQuestionKind;
  options: InteractiveQuestionOption[];
  allowCustom?: boolean;
  customPlaceholder?: string;
}

export interface InteractivePromptPayload {
  id: string;
  title?: string;
  source: "agy-acp" | "harness-pi" | "text-fallback";
  questions: InteractiveQuestion[];
  allowFreeformReply?: boolean;
}

export interface ExecutionStep {
  id: string;
  kind: "sop" | "thinking" | "tool" | "status";
  title: string;
  detail?: string;
  outputPreview?: string;
  state: "active" | "done" | "blocked" | "error";
  durationMs?: number;
}

export interface SopActivationSummary {
  engine: "upstream-core" | "fallback";
  coreVersion?: string;
  coreMode?: "local-dev" | "vendored" | "python-env" | "fallback";
  mode: "matched" | "catalog" | "miss" | "offline" | "fast_path";
  fastPathTarget?: string;
  workspaceSource?: string;
  matchedMasterId?: string;
  matchedMasterTitle?: string;
  matchScore?: number;
  gate?: string;
  unitsCount: number;
  fieldNotesCount: number;
  inhibitedCount: number;
  coolingCount: number;
  checkReqCount?: number;
  availableMastersCount?: number;
  contextBytes?: number;
  durationMs: number;
  units?: Array<{ ref: string; path: string }>;
  fieldNotes?: Array<{ unit: string; notes: string[] }>;
  inhibitedTargets?: string[];
  coolingTargets?: string[];
  checkReqTargets?: string[];
  compactionHints?: string[];
  warnings?: string[];
  unfinishedRunsCount?: number;
}

export interface SopGraphValidationResult {
  ok: boolean;
  workspace?: string;
  workspaceSource?: string;
  counts?: {
    masters: number;
    registeredNodes: number;
    mounts: number;
    runsChecked: number;
  };
  errors: string[];
  warnings: string[];
  durationMs: number;
}

export interface SopBackpropResult {
  ok: boolean;
  workspace?: string;
  unitRef?: string;
  file?: string;
  skippedDuplicate?: boolean;
  entry?: string;
  fieldNotesCount?: number;
  softCapExceeded?: boolean;
  consolidationHint?: string | null;
  ruleId?: string;
  error?: string;
}

export interface SopSanitizeResult {
  ok: boolean;
  target?: string;
  filesScanned: number;
  findings: string[];
  skippedNonUtf8: string[];
  error?: string;
}

export interface SopUpstreamUpdateCheck {
  ok: boolean;
  upstreamRepo: string;
  remoteCommitSha: string | null;
  localCommitSha: string | null;
  vendorCommitSha: string | null;
  updateAvailable: boolean;
  checkedAt: string;
  error?: string;
}

export interface UpstreamCoreStatus {
  available: boolean;
  mode: "local-dev" | "vendored" | "python-env" | "fallback";
  version: string;
  commitSha?: string | null;
  vendorCommitSha?: string | null;
  localDirty?: boolean;
  driftDetected?: boolean;
  watching?: boolean;
  hotReloadCount?: number;
  lastHotReloadAt?: string | null;
  syncedAt?: string | null;
  upstreamRepo: string;
  localDevConfigured: boolean;
  vendorReady: boolean;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: "image" | "file" | "folder";
  /** Served URL under /api/uploads/:id, /api/artifacts/raw?path=..., or data URL preview */
  url?: string;
  /** Optional relative storage filename inside data/uploads/ (for pasted/uploaded blobs) */
  storageName?: string;
  /** Direct local filesystem path (for zero-upload dragged files/folders/images) */
  localPath?: string;
  /** Extracted plain-text excerpt for text/code/markdown files so AI can inspect directly */
  textExcerpt?: string;
}

export interface GroupOriginExcerpt {
  role: "user" | "assistant";
  speakerName: string;
  content: string;
  createdAt?: string;
}

export interface GroupOriginContext {
  sourceRoomId?: string;
  leadPersonaId?: string;
  leadPersonaName: string;
  totalTurns: number;
  excerpts: GroupOriginExcerpt[];
}

export interface ChatMessage {
  id: string;
  segmentId: string;
  role: "user" | "assistant" | "system";
  personaId?: string;
  personaName?: string;
  personaAvatar?: string;
  content: string;
  attachments?: ChatAttachment[];
  createdAt: string;
  estimatedTokens: number;
  meta?: {
    kind?:
      | "rollover_notice"
      | "tool_guard"
      | "sop_update"
      | "group_review_topic"
      | "group_review_opinion"
      | "group_origin_context"
      | "client_notice"
      | "normal";
    fromSegmentId?: string;
    toSegmentId?: string;
    carriedWindowCount?: number;
    topicSummary?: string;
    reviewId?: string;
    personaRole?: string;
    reviewStatus?: "done" | "error";
    originContext?: GroupOriginContext;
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
    /** Model identifier active when this message was sent or generated */
    model?: string;
    /** Provider/runtime mode active when this message was sent or generated */
    provider?: string;
    /** Cross-room dispatch badge on the receiving user message ("📨 X 派单"). */
    source?: "dispatch";
    fromRoomId?: string;
    fromPersonaName?: string;
    reason?: string;
    /** Cross-room fixed-route handoff metadata (anti-echo circuit breaker). */
    fixedRoute?: boolean;
    viaFixedRoute?: boolean;
    routeChain?: string[];
    routeHop?: number;
    /** Manager-room bookkeeping lines written by tedcub_workspace (zero-token, never wake an AI). */
    workspaceEvent?: "dispatch_out" | "dispatch_receipt" | "workspace_result" | "dispatch_daily_override";
    /** Room the event relates to (the worker room for dispatch_out / receipt). */
    targetRoomId?: string;
    targetName?: string;
  };
}

export interface StepTokenUsage {
  freshInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export interface SegmentContextUsage {
  model: string;
  provider: string;
  lastStep?: StepTokenUsage;
  lastTurn?: StepTokenUsage;
  segmentInputTokens: number;
  segmentCacheReadTokens: number;
  contextWindow?: number;
}

export interface SegmentMeta {
  contextUsage?: SegmentContextUsage;
  segmentId: string;
  index: number;
  messageCount: number;
  estimatedTokens: number;
  startedAt: string;
  closedAt?: string;
  rolloverReason?: string;
  carriedWindowCount?: number;
  /** Concise bookmark title auto-generated on rollover (or dynamically inferred). */
  topicSummary?: string;
  /** Optional short preview snippet of the segment's focus. */
  previewText?: string;
  /** Optional external CLI session UUID bound 1:1 to this segment (reset on rollover). */
  cliSessionId?: string;
  /** External CLI provider mode that owns cliSessionId (prevents cross-CLI session mismatch). */
  cliSessionProvider?: string;
  /** Timestamp of the persona version last synced into this segment's CLI session. */
  cliPersonaSyncedAt?: string;
  /** Immutable concise Baton summarizing the previous segment (generated once on rollover). */
  carryoverBaton?: string;
  /** How carryoverBaton was generated ("llm" or "local"). */
  carryoverBatonSource?: "llm" | "local";
  /** Fixed count of raw tail messages from previous segment pinned as immutable prefix for this segment. */
  carryoverTailCount?: number;
  /** Immutable hot-context snapshot pinned at segment start to keep Prefix KV Cache warm. */
  hotContextSnapshot?: string;
  /** Digest of hot-context at last sync into this segment (used to emit lightweight deltas on resumed turns). */
  hotContextDigest?: string;
  /** Model-reported inputTokens on Turn 1 of this segment (static CLI/tool-schema baseline subtracted for rollover delta). */
  baselineInputTokens?: number;
}

export interface SegmentBookmark {
  segmentId: string;
  index: number;
  topicSummary: string;
  previewText?: string;
  messageCount: number;
  estimatedTokens: number;
  startedAt: string;
  closedAt?: string;
  isActive: boolean;
}

export type ChatRoomKind = "direct" | "group";

export type SquadTaskNodeStatus =
  | "pending"
  | "running"
  | "done"
  | "paused"
  | "skipped"
  | "error";

export interface SquadTaskNode {
  personaId?: string;
  name: string;
  role: string;
  task: string;
  dependsOn?: string[];
  subRoomId?: string;
  status: SquadTaskNodeStatus;
  replySummary?: string;
  statusReason?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface RoomSquadState {
  leadPersonaId?: string;
  projectTitle: string;
  mainBrief: string;
  phase: "idle" | "assembling" | "dispatching" | "summarizing" | "paused" | "done" | "error";
  pausedAtIndex?: number;
  pausedMemberName?: string;
  pendingFollowUps?: string[];
  nodes: SquadTaskNode[];
  updatedAt: string;
}

export type RoomAuthPreset = "readonly" | "workspace" | "full-auto";
export type RoomAuthAction = "allow" | "ask" | "deny";
export type RoomAuthCapability =
  | "read"
  | "edit"
  | "bash"
  | "web"
  | "mcp"
  | "external_directory"
  /** Cross-room orchestration (UI name: 主管). Only meaningful on direct rooms; default deny. */
  | "orchestrate";

export interface RoomAuthState {
  preset: RoomAuthPreset;
  capabilities?: Partial<Record<RoomAuthCapability, RoomAuthAction>>;
  allowedDirectories?: string[];
  sessionGrants?: string[];
  /** When true (default), dynamically bind this chat's currently focused project directory into allowedDirectories. */
  autoBindFocusDir?: boolean;
  updatedAt: string;
}

export interface PendingDispatchReport {
  /** Manager room that originated (or took over) the pending dispatch report. */
  requestedByRoomId: string;
  /** ISO timestamp when the dispatch started. */
  dispatchAt: string;
  /** Optional dispatch reason for clear receipt context. */
  reason?: string;
  /** True once the initial dispatch turn settled while detached self_check work stayed active. */
  awaitingSelfCheck?: boolean;
}

export interface PendingSupervisorHandoffNotice {
  fromRoomId?: string;
  fromName?: string;
  toRoomId: string;
  toName: string;
  reason?: string;
  at: string;
}

export interface VirtualRoom {
  id: string;
  kind?: ChatRoomKind;
  primaryPersonaId?: string;
  /** When a direct persona chat is packed into a Semantic Packing Group, points to that group's room id. */
  parentGroupId?: string;
  /** Origin of an auto-spawned hidden child sub-room ("squad" vs "workflow"). */
  subRoomOrigin?: SubRoomOrigin;
  /** Metadata for a workflow-runner stage sub-room (persisted inside room_json, no schema migration). */
  workflowMeta?: WorkflowSubRoomMeta;
  /** True when the user explicitly opened or chatted in this 1-on-1 room (keeps auto squad sub-rooms out of Sidebar). */
  userInitiatedDirect?: boolean;
  /** Current direct supervisor room id for an employee room (set on create/dispatch/handoff). */
  supervisorRoomId?: string;
  /** ISO timestamp of the latest supervisor assignment or handoff. */
  supervisorAssignedAt?: string;
  /** Pending cross-turn dispatch report (persists across detached self_check hops until final settlement). */
  pendingDispatchReport?: PendingDispatchReport;
  /** One-shot handoff notice delivered silently on the worker's next turn (zero-blocking even when busy). */
  pendingHandoffNotice?: PendingSupervisorHandoffNotice;
  pinned?: boolean;
  pinnedAt?: string;
  archived?: boolean;
  archivedAt?: string;
  /** Per-room opt-in: keep Mac awake (`caffeinate -i`) while this room's chat/squad process is running. Default false. */
  preventSleep?: boolean;
  /** Timestamp when user deleted/cleared visible chat history while keeping the persona in Contacts. */
  clearedAt?: string;
  clearedTs?: number;
  deletedAt?: string;
  /** Lightweight dynamic subtitle showing current focus / latest topic preview. */
  latestTopicSummary?: string;
  /** Single-line plain-text preview of the room's true latest message (user or assistant) for WeChat-style sidebar. */
  lastMessagePreview?: string;
  /** Ultra-light shared group SOP anchor brief (tens to hundreds of tokens, never full transcripts). */
  sharedBrief?: string;
  /** Persisted lightweight task-graph checkpoint for squad-orchestrated groups (survives reloads & feeds Lead replanning). */
  squadState?: RoomSquadState;
  /** Optional per-room provider module + model override so rooms can independently run different interfaces concurrently. */
  preferredLlm?: {
    mode: string;
    model: string;
    effort?: ThinkingEffort;
  };
  /** Per-room persisted authorization policy & state-linked grants (overrides global new-chat default). */
  authState?: RoomAuthState;
  name: string;
  description: string;
  icon: string;
  personas: Persona[];
  activePersonaId: string;
  activeSegmentId: string;
  segments: SegmentMeta[];
  runState: SopRunState;
  assets: LogicalAsset[];
  createdAt: string;
  updatedAt: string;
}

export interface ModelTokenOverride {
  /** Soft token rollover limit bound specifically to this provider::model combination. */
  softTokenLimit: number;
  /** ISO timestamp when this model-specific limit was last calibrated or manually pinned. */
  updatedAt: string;
  /** Whether this binding came from live calibration ("calibrated") or manual click ("manual"). */
  source: "calibrated" | "manual";
  /** Optional concise note (e.g. "1h TTL + heavy MCP calibrated"). */
  note?: string;
}

export interface ContextStrategyConfig {
  /** Soft token ceiling per active segment before silent rollover (default 60000). */
  rolloverSoftTokenLimit: number;
  /** Whether soft token limit auto-matches known models ("auto") or stays manually pinned ("manual"). */
  rolloverSoftTokenMode?: "auto" | "manual";
  /** Per-model (`${provider}::${model}`) latest calibrated or manually bound soft token limits. */
  modelTokenOverrides?: Record<string, ModelTokenOverride>;
  /** Legacy window turns setting (retained for compatibility). */
  rolloverWindowTurns: number;
  /** Whether to auto-generate a concise Baton summary on segment rollover (default true). */
  autoRolloverBaton: boolean;
  /** Fixed number of verbatim tail turns carried as immutable prefix across a rollover boundary (default 2). */
  rolloverCarryoverTurns: number;
  /** Optional persisted personal SOP hub directory (overrides env fallback when set). */
  sopHubDir?: string | null;
  /** Optional persisted default workspace root directory (preferred cwd over SOP_HUB_DIR / fallback workspace). */
  workspaceRootDir?: string | null;
}

export interface KernelConfig {
  dataDir: string;
  rolloverSoftTokenLimit: number;
  rolloverSoftTokenMode?: "auto" | "manual";
  modelTokenOverrides?: Record<string, ModelTokenOverride>;
  rolloverWindowTurns: number;
  autoRolloverBaton?: boolean;
  rolloverCarryoverTurns?: number;
  sopHubDir?: string | null;
  workspaceRootDir?: string | null;
  /** Optional override for the platform-native fallback convergence directory (mainly for tests/custom setups). */
  fallbackWorkspaceDir?: string | null;
  sopCoreDir?: string | null;
  vendorCoreDir?: string | null;
}

export type UsageSemantics = "per-step" | "turn-cumulative";

export interface WorkingContext {
  room: VirtualRoom;
  persona: Persona;
  segmentId: string;
  /** Byte-frozen static prefix for the active segment (preserves Prefix KV Cache across turns). */
  systemPrompt: string;
  /** Per-turn mutable runtime tail (latest steps, recent LRU assets, live trails, dynamic SOP block). */
  dynamicTurnContext?: string;
  windowMessages: ChatMessage[];
  matchedTrails: TrailEntry[];
  hardInhibitedTargets: string[];
  sopActivation?: SopActivationSummary;
  sopPromptBlock?: string;
  /** True on the first substantive turn of an uninitialized persona. */
  personaNeedsInit?: boolean;
  /** Parent group providing lightweight shared SOP anchor (never full cross-member logs). */
  parentGroup?: VirtualRoom | null;
  /** Resolved response & prompt locale for this turn ("en" canonical base, "zh-CN" localized). */
  locale?: AppLocale;
  /** True when explicit single-file micro-Q&A Fast-Path bypassed heavy hub/hot-context injection. */
  fastPath?: boolean;
}

export interface ToolGuardDecision {
  allowed: boolean;
  reason?: string;
  matchedTrail?: TrailEntry;
  registeredAsset?: LogicalAsset;
}

export interface RolloverEvent {
  triggered: boolean;
  fromSegmentId?: string;
  toSegmentId?: string;
  fromSegmentTokens?: number;
  carriedWindowCount?: number;
  topicSummary?: string;
  reason?: string;
  carryoverBaton?: string;
  carryoverBatonSource?: "llm" | "local";
}

export interface ChatDatasetRecord {
  id: string;
  roomId: string;
  roomName: string;
  roomKind: ChatRoomKind;
  segmentId: string;
  role: "user" | "assistant" | "system";
  personaId?: string;
  personaName?: string;
  content: string;
  attachments?: ChatAttachment[];
  createdAt: string;
  createdTs: number;
  deletedAt?: string | null;
}

export interface ChatArchiveStats {
  dbFileName: string;
  dbSizeBytes: number;
  activeRooms: number;
  hiddenRooms: number;
  deletedRooms: number;
  totalMessages: number;
  activeMessages: number;
  totalPersonas: number;
  oldestMessageAt: string | null;
  newestMessageAt: string | null;
}

export type TrashCharacterReason = "unfollowed" | "chat_cleared" | "hidden";

export interface TrashCharacterItem extends VirtualRoom {
  messageCount: number;
  trashReason: TrashCharacterReason;
  trashedAt: string;
}

export interface PagedTrashResult {
  deletedRooms: TrashCharacterItem[];
  hasMore: boolean;
  nextBeforeTs: number | null;
  totalCount: number;
}

export interface PagedDatasetResult {
  records: ChatDatasetRecord[];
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
  roomKind: ChatRoomKind;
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
  roomKind: ChatRoomKind;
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

export interface PagedRoomMessagesResult {
  segmentId: string;
  previousSegmentId: string | null;
  nextSegmentId: string | null;
  messages: ChatMessage[];
  hasMoreOlder: boolean;
  nextBeforeTs: number | null;
  nextBeforeId: string | null;
  windowStartIso: string | null;
  windowEndIso: string | null;
}

export interface ConversationSummaryBaton {
  roomId: string;
  roomName: string;
  generatedAt: string;
  messageCount: number;
  timeRange: {
    startAt: string | null;
    endAt: string | null;
  };
  plainText: string;
}

export type RewindMode = "after" | "before";

export type FileMutationAction = "created" | "modified" | "touched";
export type FileMutationSource = "builtin" | "agy-acp" | "external-cli";

export interface FileMutationRecord {
  path: string;
  action: FileMutationAction;
  /** Path to pre-edit snapshot inside `<dataDir>/rewind-backups/<roomId>/` when safely captured */
  backupPath?: string;
  /** SHA-256 hex digest of file bytes before mutation (when modified & captured) */
  preHash?: string;
  /** SHA-256 hex digest of file bytes at end of turn (used to warn on manual post-turn edits) */
  postHash?: string;
  source: FileMutationSource;
  toolName?: string;
}

export interface RewindFilePreviewItem {
  path: string;
  action: FileMutationAction;
  reversible: boolean;
  conflict?: boolean;
  conflictKind?: "modified" | "deleted";
  source: FileMutationSource;
  toolName?: string;
  existsNow: boolean;
}

export interface RewindPreviewResult {
  roomId: string;
  targetMessageId: string;
  mode: RewindMode;
  removedCount: number;
  files: RewindFilePreviewItem[];
}

export interface RewindFileActionResult {
  path: string;
  status: "trashed" | "restored" | "skipped" | "error";
  reason?: string;
}

export interface RewindResult {
  rewindId: string;
  roomId: string;
  targetMessageId: string;
  mode: RewindMode;
  removedCount: number;
  activeSegmentId: string;
  restoredInputText?: string;
  restoredAttachments?: ChatAttachment[];
  fileRewind?: {
    revertedCount: number;
    trashedCount: number;
    restoredCount: number;
    skippedCount: number;
    results: RewindFileActionResult[];
  };
  room: VirtualRoom;
}

export interface UndoRewindResult {
  rewindId: string;
  roomId: string;
  restoredCount: number;
  room: VirtualRoom;
}

export const SQUAD_DELEGATE_MARKER = "<!-- tedcub:squad-delegate -->";
export const WORKFLOW_STAGE_MARKER = "<!-- tedcub:workflow-stage -->";

export type ThinkingEffort = typeof import("./llm-effort.js").THINKING_EFFORTS[number];

export type SubRoomOrigin = "squad" | "workflow";

export type WorkflowStageId =
  | "research"
  | "backend"
  | "frontend"
  | "review"
  | "summary";

export interface WorkflowSubRoomMeta {
  runId: string;
  projectRoomId: string;
  stage: WorkflowStageId;
  /** 1-based; increments whenever a fallback model creates a replacement sub-room for the same stage. */
  attempt: number;
  status: "active" | "superseded" | "archived";
  replacedByRoomId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  assignedModel?: { mode: string; model: string; effort?: ThinkingEffort };
}

export interface WorkflowModelCandidate {
  mode: string;
  model: string;
  baseUrl?: string;
  effort?: ThinkingEffort;
}

export interface WorkflowStageTemplate {
  primary: WorkflowModelCandidate;
  fallbacks: WorkflowModelCandidate[];
  sameModelRetries: number;
  authPreset: RoomAuthPreset;
  systemPrompt?: string;
  /** Phase 2 dual-track skills mounting (`{ available?, required? }` or flat `string[]` treated as `required`). */
  skills?: WorkflowStageSkillsInput;
}

export interface WorkflowProfileConfig {
  hostAccess?: boolean;
  maxBotAutoHostReReviews?: number;
  extraAllowedDirectories?: string[];
  reviewLoopbackUrls?: string[];
  description: string;
  stages: Record<WorkflowStageId, WorkflowStageTemplate>;
}

export interface WorkflowProfilesFile {
  schemaVersion: 1;
  active: string;
  concurrencyLimits?: Record<string, number>;
  profiles: Record<string, WorkflowProfileConfig>;
}

export type FindingSeverity = "P0" | "P1" | "P2";
export type FindingOwner = "frontend" | "backend" | "contract";
export type FindingCategory = "core_blocker" | "regression" | "edge_case_nitpick" | "environment_blocker";
export type ReviewVerdict = "PASS" | "PASS_WITH_NOTES" | "CHANGES_REQUESTED";

export interface WorkflowReviewFinding {
  severity: FindingSeverity;
  owner: FindingOwner;
  location: string;
  problem: string;
  suggestion: string;
  category?: FindingCategory;
  introducedInRound?: boolean;
}

export interface WorkflowReviewOutput {
  verdict: ReviewVerdict;
  summary: string;
  contractCheck: string;
  findings: WorkflowReviewFinding[];
  requiredChecks: string[];
}

export interface WorkflowReviewRecord extends WorkflowReviewOutput {
  round: number;
  subRoomId: string;
  blockingCount: number;
  noteCount: number;
  recordedAt: string;
  /** Workspace contents at the start of independent review. */
  workspaceFingerprint?: string;
}

export type WorkflowGateChoice =
  | "summarize"
  | "fix-all"
  | "re-review"
  | "escalate"
  | "instruct-frontend"
  | "instruct-backend"
  | "instruct-contract"
  | "stop"
  | "retry"
  | "switch-model"
  | "continue"
  | "provide-input";

export type WorkflowFailureCategory =
  | "quota_or_billing"
  | "safety_refusal"
  | "auth_or_access"
  | "empty_output"
  | "turn_aborted"
  | "validation_failed"
  | "provider_error"
  | "server_restarted";

export type WorkflowGateDecidedBy = "project-bot" | "human";

export type WorkflowGateKind =
  | "review"
  | "host_verification"
  | "bot_intervention"
  | "switch"
  | "handoff"
  | "longtask-limit"
  | "longtask-input"
  | "error";

export type WorkflowFindingEvolutionCategory = "real_regression" | "nitpick" | "unclassified";

export type WorkflowEvolutionTrend =
  | "passed"
  | "nitpick_only"
  | "regression_detected"
  | "stagnant"
  | "converging"
  | "initial";

export interface WorkflowNewFindingBreakdownItem {
  owner: FindingOwner;
  severity: FindingSeverity;
  location: string;
  problem: string;
  category: WorkflowFindingEvolutionCategory;
  reason: string;
}

export interface WorkflowRoundEvolution {
  blockingCountsByRound: number[];
  fixedFromPrevious: number | null;
  uncertainMatching: boolean;
  newlyIntroducedCount: number;
  newlyIntroducedBreakdown: {
    realRegressionCount: number;
    nitpickCount: number;
    unclassifiedCount: number;
    items: WorkflowNewFindingBreakdownItem[];
  };
  allCurrentBlockersAreNitpick: boolean;
  consecutiveRegressionRounds: number;
  stagnantRounds: number;
  trend: WorkflowEvolutionTrend;
}

export interface WorkflowGateAuthority {
  convergenceFuseTriggered?: boolean;
  convergenceFuseReason?: "max_total_repair_rounds" | "max_consecutive_stagnant_bot_interventions";
  fuseSoftRetries?: number;
  gateKind?: WorkflowGateKind;
  botInterventionsUsed?: number;
  maxBotInterventions?: number;
  botInterventionsRemaining?: number;
  gateMode: "bot-auto" | "human";
  authority: WorkflowGateDecidedBy;
  mustEscalateToHuman: boolean;
  escalationReasons: string[];
  allowedBotChoices: WorkflowGateChoice[];
  recommendedAction: string;
  recommendedReason: string;
  botAutoGateRoundsUsed?: number;
  maxBotAutoGateRounds?: number;
  botAutoGateRoundsRemaining?: number;
  botAutoHostReReviewsUsed?: number;
  maxBotAutoHostReReviews?: number;
  botAutoHostReReviewsRemaining?: number;
  botAutoHandoffRetriesUsed?: number;
  maxBotAutoHandoffRetries?: number;
  botAutoHandoffRetriesRemaining?: number;
  botAutoLongTaskContinuesUsed?: number;
  maxBotAutoLongTaskContinues?: number;
  botAutoLongTaskContinuesRemaining?: number;
}

export interface WorkflowRejectedBotAnswer {
  wait: string;
  choice: string;
  reason?: string;
  cause: string[];
  rejectedAt: string;
}

export type WorkflowSkillMode = "replace" | "append";
export type WorkflowSkillTier = "required" | "available";

export type WorkflowStageSkillsInput =
  | string[]
  | {
      available?: string[];
      required?: string[];
    };

export interface WorkflowResolvedSkill {
  ref: string;
  name: string;
  description: string;
  path: string;
  sha256: string;
  source: string;
  tier: WorkflowSkillTier;
}

export type WorkflowResolvedSkillsByStage = Record<
  WorkflowStageId,
  {
    required: WorkflowResolvedSkill[];
    available: WorkflowResolvedSkill[];
  }
>;

export interface WorkflowLongTaskRecord {
  taskId: string;
  runId: string;
  stage: WorkflowStageId;
  command: string;
  cwd: string;
  launchMode: "systemd-user" | "detached";
  /** Missing on legacy records, which used bubblewrap. */
  isolationMode?: "bwrap" | "host-native";
  unitName?: string;
  /** A dispatch with an uncertain outcome must verify this description before stopping its unit. */
  pendingUnitDescription?: string;
  pid?: number;
  wrapperPid?: number;
  logPath: string;
  metaPath: string;
  status: "running" | "done" | "failed" | "stopped";
  exitCode?: number | null;
  ownedByRun: boolean;
  processLostCount?: number;
  processLostFirstSeenAt?: string | null;
  startedAt: string;
  completedAt?: string | null;
  cleanupRequestedAt?: string | null;
  summary?: string;
}

export interface WorkflowRetrospectiveResult {
  status: "written" | "no_signal" | "no_target" | "degraded";
  extractedCount: number;
  writtenPaths: string[];
  warning?: string;
  createdAt: string;
}

export interface WorkflowGateState {
  openedWorkspaceFingerprint?: string;
  interventionTriggers?: WorkflowBotInterventionTrigger[];
  rootCauseReport?: string;
  gateId: string;
  baseGateId?: string;
  gateKind?: WorkflowGateKind;
  reopenAttempt?: number;
  round: number;
  reason: string;
  humanOnly: boolean;
  recommendedChoice: WorkflowGateChoice;
  allowedChoices: WorkflowGateChoice[];
  summary: string;
  blockingCount: number;
  noteCount: number;
  openedAt: string;
  extraAutoRepairUsed?: number;
  evolution?: WorkflowRoundEvolution;
  authority?: WorkflowGateAuthority;
  rejectedBotAnswers?: WorkflowRejectedBotAnswer[];
  /** Stage that exhausted all candidates (set on `switch` gates). */
  failedStage?: WorkflowStageId;
  /** Pipeline phase to resume from after resolving a `switch` gate. */
  failedEntryPoint?: "research" | "dev" | "review" | "summary" | "repair";
  /** Suggested alternative model candidates for `switch-model` gate resolution. */
  switchCandidates?: WorkflowModelCandidate[];
}

export interface WorkflowGateDecision {
  baselineBlockingCount?: number;
  gateId: string;
  gateKind?: WorkflowGateKind;
  round: number;
  choice: WorkflowGateChoice;
  decidedBy: WorkflowGateDecidedBy;
  reason?: string;
  switchModel?: WorkflowModelCandidate;
  /** Workspace and capability at the time of a host gate’s human-directed repair. */
  hostVerificationRepair?: { hostAccess: boolean; workspaceFingerprint?: string };
  authority?: WorkflowGateDecidedBy;
  mustEscalateToHuman?: boolean;
  escalationReasons?: string[];
  rejectedBotAnswers?: WorkflowRejectedBotAnswer[];
  decidedAt: string;
}

export interface WorkflowStageAttempt {
  attempt: number;
  subRoomId: string;
  mode: string;
  model: string;
  effort?: ThinkingEffort;
  outcome: "running" | "ok" | "failed" | "superseded" | "aborted";
  failureCategory?: WorkflowFailureCategory;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
}

export type WorkflowStageStatus =
  | "pending"
  | "running"
  | "done"
  | "skipped"
  | "failed"
  | "awaiting_repair";

export interface WorkflowStageRuntimeState {
  status: WorkflowStageStatus;
  activeSubRoomId: string | null;
  supersededSubRoomIds: string[];
  attempts: WorkflowStageAttempt[];
  latestOutputExcerpt: string | null;
  contractVersion?: number;
  /** Complete text of the successful research output for contractVersion. */
  contractText?: string;
  queueReason?: string | null;
}

export interface WorkflowWorktreeInfo {
  path: string;
  branch: string;
  baseCommit: string;
  status: "active" | "cleaned" | "skipped";
  skipReason?: string;
  cleanedAt?: string;
  archiveSummary?: {
    headCommit?: CommitInfo | null;
    aheadCount?: number | null;
    changedFileCount?: number;
    changedFilesSample?: string[];
    mergedIntoMain?: boolean;
  };
}

export type WorkflowDeliveryStatus = "not_ready" | "unmerged" | "merging" | "merged" | "merge_blocked" | "discarded";
export type WorkflowDeliveryPolicy = "auto_p2_then_merge" | "merge_only";

export interface WorkflowDeliveryP2Item {
  findingSummary: string;
  action: "fixed" | "deferred" | "skipped";
  note?: string;
}

export interface WorkflowDeliveryState {
  status: WorkflowDeliveryStatus;
  policy: WorkflowDeliveryPolicy;
  approvedBy: "human" | null;
  approvedAt: string | null;
  mergeInstruction?: string | null;
  /** Rotated on every authorized dispatch so delayed reports cannot modify the next attempt. */
  attemptId?: string;
  mergeStartedAt: string | null;
  mergedAt: string | null;
  targetBranch: string | null;
  /** Git evidence captured before the authorized Bot may change or clean a source worktree. */
  gitEvidence?: {
    targetTip: string;
    /** Older authorization records have no completeness metadata. */
    complete?: boolean;
    truncated?: boolean;
    fileCount?: number;
    byteCount?: number;
    files: Array<{
      path: string;
      blob: string | null;
      mode?: "100644" | "100755";
      role?: "backend" | "frontend";
    }>;
  };
  mergedCommits: string[];
  p2Handled: WorkflowDeliveryP2Item[];
  verificationSummary: string | null;
  blockedReason: string | null;
  summary: string | null;
  updatedAt: string;
  updatedBy: "system" | "human" | "project-bot";
}

export interface WorkflowFinalReviewState {
  botSignoff?: { decidedAt: string; round: number; gateId: string; summary: string };
  summarySubRoomId: string | null;
  summaryExcerpt: string | null;
  overlappingFiles: string[];
  finalizedBy: "human" | null;
  finalizedAt: string | null;
  delivery?: WorkflowDeliveryState;
}

/** Compatibility for schemaVersion 1 runs saved before delivery receipts existed. */
export function workflowDeliveryStatus(run: Pick<WorkflowRunState, "status" | "finalReview">): WorkflowDeliveryStatus {
  if (run.finalReview.delivery) return run.finalReview.delivery.status;
  if (run.status === "awaiting_final_review" || run.status === "done") return "unmerged";
  if (run.status === "stopped" || run.status === "failed") return "discarded";
  return "not_ready";
}

export type WorkflowNotificationMode = "quiet" | "verbose";

export type WorkflowRepairParallelMode = "serial_on_both" | "parallel";

export type WorkflowBotInterventionTrigger =
  | "stagnant"
  | "persistent_blocker"
  | "consecutive_regressions"
  | "auto_round_threshold"
  | "manual_pause"
  | "quota_exhausted"
  | "security_overreach";

export interface WorkflowBotInterventionRecord {
  gateId: string;
  round: number;
  triggers: WorkflowBotInterventionTrigger[];
  openedAt: string;
  resolvedAt?: string;
  decidedBy?: WorkflowGateDecidedBy;
  choice?: WorkflowGateChoice;
  reason?: string;
  diagnosis?: string;
  changedFiles?: { backend: string[]; frontend: string[] };
  verification?: {
    status: "running" | "passed" | "failed" | "recovery_required";
    files: Array<{ role: "backend" | "frontend"; path: string; sha256: string }>;
    checks: Array<{
      role: "backend" | "frontend";
      testFiles: string[];
      testFileDigests?: string[];
      passed: boolean;
      testsPassed: number;
      checkedAt: string;
    }>;
  };
  reviewResult?: Pick<WorkflowReviewRecord, "round" | "verdict" | "blockingCount" | "summary">;
  escalatedToHuman?: boolean;
}

export interface WorkflowContractMirrorRecord {
  round: number;
  path: string;
  status: "mirrored" | "skipped_dirty" | "skipped_unsafe";
  sha256?: string;
  reason?: string;
}

export interface WorkflowRunOptions {
  maxTotalRepairRounds?: number;
  maxConsecutiveStagnantBotInterventions?: number;
  repairParallelMode?: WorkflowRepairParallelMode;
  sharedContractPaths?: string[];
  botInterventionAfterRound?: number;
  maxBotInterventions?: number;
  hostAccess?: boolean;
  extraAllowedDirectories?: string[];
  reviewLoopbackUrls?: string[];
  skipFrontend: boolean;
  skipBackend: boolean;
  useWorktree: boolean;
  worktreeDegradedReason?: string;
  baseRef: string;
  maxRounds: number;
  gateMode: "bot-auto" | "human";
  /** Mother-room notice verbosity: "quiet" (default, progress on panel only; gates/failures/final review notify room) or "verbose". */
  notificationMode?: WorkflowNotificationMode;
  /** Phase 2: bot-auto governance quotas (defaults: 3 / 2 / 2). */
  maxBotAutoGateRounds?: number;
  maxBotAutoHostReReviews?: number;
  maxBotAutoHandoffRetries?: number;
  maxBotAutoLongTaskContinues?: number;
  /** Phase 2: stage dual-track skill merge mode and per-stage overrides. */
  /** Auto-resume runs interrupted mid-stage after server restart (default true when engine is configured). */
  autoResumeAfterRestart?: boolean;
  skillMode?: WorkflowSkillMode;
  skills?: Partial<Record<WorkflowStageId, WorkflowStageSkillsInput>>;
  /** Optional per-stage model candidate override for this single run. */
  models?: Partial<Record<WorkflowStageId, WorkflowModelCandidate>>;
}

export type WorkflowRunStatus =
  | "pending"
  | "running"
  | "waiting_gate"
  | "awaiting_final_review"
  | "paused"
  | "done"
  | "stopped"
  | "failed";

export type WorkflowCurrentStage =
  | "research"
  | "dev"
  | "review"
  | "repair"
  | "summary"
  | null;

export interface WorkflowOperationalCounters {
  consecutiveStagnantBotInterventions?: number;
  botInterventionsUsed?: number;
  botAutoHostReReviewsUsed?: number;
  botAutoHandoffRetriesUsed: number;
  botAutoLongTaskContinuesUsed: number;
}

export interface WorkflowRunState {
  schemaVersion: 1;
  runId: string;
  revision: number;
  proposalId?: string;
  title?: string;
  proposalTitle?: string;
  projectRoomId: string;
  projectSlug: string;
  projectRoot: string;
  profileName: string;
  task: string;
  constraints?: string;
  options: WorkflowRunOptions;
  status: WorkflowRunStatus;
  pauseReason?: string | null;
  currentStage: WorkflowCurrentStage;
  currentRound: number;
  autoRoundsUsed: number;
  extraBotAutoRepairsUsed?: number;
  operationalCounters?: WorkflowOperationalCounters;
  botInterventions?: WorkflowBotInterventionRecord[];
  contractMirrors?: WorkflowContractMirrorRecord[];
  rootCauseReport?: string;
  resolvedSkills?: WorkflowResolvedSkillsByStage;
  longTasks?: WorkflowLongTaskRecord[];
  retrospective?: WorkflowRetrospectiveResult | null;
  worktrees: {
    backend: WorkflowWorktreeInfo | null;
    frontend: WorkflowWorktreeInfo | null;
  };
  stages: Record<WorkflowStageId, WorkflowStageRuntimeState>;
  reviews: WorkflowReviewRecord[];
  activeGate: WorkflowGateState | null;
  gateDecisions: WorkflowGateDecision[];
  finalReview: WorkflowFinalReviewState;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowRunView extends WorkflowRunState {
  displayTitle: string;
  proposalPath?: string;
}

export type WorktreeRole = "backend" | "frontend";

export type WorktreeHealthState =
  | "running"
  | "awaiting_merge"
  | "merged_cleanable"
  | "stale_dirty"
  | "missing_dir";

export interface CommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  committedAt: string;
}

export interface TrunkCommit extends CommitInfo {
  behindMainCount: number | null;
}

export interface ChangedFile {
  path: string;
  status: "M" | "A" | "D" | "?";
  additions: number | null;
  deletions: number | null;
}

export interface WorktreeItem {
  runId: string;
  displayTitle: string;
  proposalTitle?: string;
  proposalId?: string;
  projectRoomId: string;
  runStatus: WorkflowRunStatus;
  runCreatedAt: string;
  runUpdatedAt: string;
  finalizedAt?: string | null;
  stageSubRoomId: string | null;
  role: WorktreeRole;
  branch: string;
  path: string;
  exists: boolean;
  registeredInGit: boolean;
  baseCommit: CommitInfo | null;
  headCommit: CommitInfo | null;
  aheadCount: number | null;
  behindMainCount: number | null;
  dirtyCount: number | null;
  changedFiles: ChangedFile[];
  overlappingFiles: string[];
  healthState: WorktreeHealthState;
}

export interface WorktreeOrphan {
  kind: "untracked_git_worktree" | "empty_residual_dir";
  path: string;
  branch: string | null;
}

export interface WorktreeProjectSnapshot {
  projectRoot: string;
  projectSlug: string;
  mainRepo: { branch: string | null; headCommit: CommitInfo | null; mainDirtyCount: number | null };
  trunkCommits: TrunkCommit[];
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

export interface WorktreeError {
  ok: false;
  code: string;
  message: string;
  requiresConfirmation?: boolean;
  confirmationId?: string;
  warnings?: string[];
}

export interface WorktreeCleanupResponse {
  ok: true;
  removedPath: string;
  kind: WorktreeOrphan["kind"];
  warnings: string[];
}

export type WorkflowStreamEvent =
  | {
      type: "workflow_snapshot";
      revision: number;
      runs: WorkflowRunView[];
    }
  | {
      type: "workflow_run_updated";
      revision: number;
      runId: string;
      projectRoomId: string;
      run: WorkflowRunView;
    }
  | {
      type: "workflow_stage_live";
      runId: string;
      projectRoomId: string;
      stage: WorkflowStageId;
      subRoomId: string;
      status: "running" | "waiting_approval";
      liveText?: string;
      activeStepTitle?: string;
      startedAt: number;
    }
  | {
      type: "workflow_review_recorded";
      revision: number;
      runId: string;
      projectRoomId: string;
      round: number;
      review: WorkflowReviewRecord;
    }
  | {
      type: "workflow_gate_opened";
      revision: number;
      runId: string;
      projectRoomId: string;
      gate: WorkflowGateState;
    }
  | {
      type: "workflow_gate_resolved";
      revision: number;
      runId: string;
      projectRoomId: string;
      gateId: string;
      decision: WorkflowGateDecision;
    }
  | {
      type: "workflow_terminal";
      revision: number;
      runId: string;
      projectRoomId: string;
      status: "awaiting_final_review" | "done" | "stopped" | "failed";
      summaryExcerpt?: string;
    };

export function isWorkflowSubRoom(
  room?: Pick<VirtualRoom, "subRoomOrigin" | "workflowMeta" | "personas" | "primaryPersonaId"> | null,
): boolean {
  if (!room) return false;
  if (room.subRoomOrigin === "workflow" || Boolean(room.workflowMeta)) {
    return true;
  }
  const personas = Array.isArray(room.personas) ? room.personas : [];
  const primary = personas.find((p) => p.id === room.primaryPersonaId) || personas[0];
  return Boolean(primary?.systemPrompt && primary.systemPrompt.includes(WORKFLOW_STAGE_MARKER));
}

export function collectActiveParentRoomIds(
  rooms: ReadonlyArray<Pick<VirtualRoom, "id" | "kind" | "archived" | "deletedAt" | "subRoomOrigin" | "workflowMeta">>,
): { activeParentIds: Set<string>; activeGroupIds: Set<string> } {
  const activeParentIds = new Set<string>();
  const activeGroupIds = new Set<string>();
  for (const r of rooms) {
    if (!r || r.archived || r.deletedAt) continue;
    if (r.subRoomOrigin === "workflow" || r.workflowMeta) continue;
    activeParentIds.add(r.id);
    if (r.kind === "group") {
      activeGroupIds.add(r.id);
    }
  }
  return { activeParentIds, activeGroupIds };
}

/**
 * Unified child sub-room visibility guard shared across kernel, server, and web-chat:
 * - Workflow stage sub-rooms (`subRoomOrigin === "workflow"`) are hidden whenever their parent
 *   project room (whether `kind: "direct"` or `kind: "group"`) is in `activeParentIds` (and remain
 *   hidden even after drill-down inspection because workflow sub-rooms never escape to the sidebar).
 * - Squad / group-packed direct sub-rooms preserve the existing `kind === "group"` parent semantics.
 */
export function isHiddenChildSubRoom(
  room: Pick<
    VirtualRoom,
    "kind" | "parentGroupId" | "subRoomOrigin" | "workflowMeta" | "personas" | "primaryPersonaId" | "archived"
  >,
  activeParentIds: ReadonlySet<string>,
  activeGroupIds?: ReadonlySet<string>,
): boolean {
  if (!room) return false;
  if (isWorkflowSubRoom(room)) {
    return true;
  }
  if ((room.kind || "direct") === "direct" && room.parentGroupId) {
    const groupSet = activeGroupIds ?? activeParentIds;
    return groupSet.has(room.parentGroupId);
  }
  return false;
}

export interface SquadDelegateSpec {
  name: string;
  role: string;
  bio?: string;
  task: string;
  avatar?: string;
  /** Optional upstream member names/roles that must complete before this member runs (enables light DAG waves). */
  dependsOn?: string[];
}

export interface SquadRemoveSpec {
  name: string;
  reason?: string;
}

export interface SquadPlanSpec {
  mode?: "create" | "merge";
  autoExecute?: boolean;
  projectTitle: string;
  mainBrief: string;
  keepCompleted?: string[];
  delegates: SquadDelegateSpec[];
  removeMembers?: SquadRemoveSpec[];
}

export type SquadMemberRunStatus =
  | "pending"
  | "running"
  | "done"
  | "paused"
  | "skipped"
  | "error";

export interface SquadMemberRunState {
  specName: string;
  personaId?: string;
  personaName: string;
  personaAvatar: string;
  role: string;
  task: string;
  dependsOn?: string[];
  subRoomId?: string;
  status: SquadMemberRunStatus;
  liveText?: string;
  replyExcerpt?: string;
  fullReply?: string;
  error?: string;
  statusReason?: string;
  startedAt?: number;
  completedAt?: number;
}

export type SquadFlowPhase =
  | "idle"
  | "assembling"
  | "dispatching"
  | "summarizing"
  | "paused"
  | "done"
  | "error";

export interface SquadDispatchRunRecord {
  key: string;
  sourceRoomId: string;
  groupRoomId?: string;
  leadPersonaId?: string;
  projectTitle: string;
  mainBrief: string;
  phase: SquadFlowPhase;
  statusText: string;
  members: SquadMemberRunState[];
  removedMembers?: SquadRemoveSpec[];
  pausedAtIndex?: number;
  pausedBy?: "group" | "member";
  pausedSubRoomId?: string;
  pausedMemberName?: string;
  activeSubRoomId?: string;
  activeStepIndex?: number;
  updatedAt: number;
}

export interface SquadPendingApprovalSnapshot {
  requestId: string;
  roomId?: string;
  source: "harness-pi" | "agy-acp" | "mcp" | "external-agent";
  toolName: string;
  capability: "read" | "edit" | "bash" | "web" | "mcp" | "external_directory" | "orchestrate";
  title: string;
  detail?: string;
  command?: string;
  targetPaths?: string[];
  reason: string;
  createdAt: string;
}

export interface SquadLiveFlowSnapshot {
  recordKey: string;
  groupRoomId: string;
  phase: "assembling" | "dispatching" | "summarizing";
  activeBackendRoomId: string;
  activeRunId?: string;
  speaker: Persona | null;
  stepIndex: number;
  totalMembers: number;
  badgeText?: string;
  liveText: string;
  steps: ExecutionStep[];
  plan?: TaskPlanStep[];
  interactivePrompt?: InteractivePromptPayload | null;
  pendingApprovals?: SquadPendingApprovalSnapshot[];
  startedAt: number;
}

export type ScheduledTaskMode = "notify" | "execute";
export type ScheduledTaskKind = "once" | "interval" | "cron";
export type ScheduledTaskStatus = "active" | "paused" | "completed" | "error";
export type ScheduledTaskPurpose = "user_task" | "self_check";

export type ScheduledTaskRecoveryKind =
  | "resource_defer"
  | "transient_network"
  | "timeout_stall"
  | "mid_task_drop"
  | "unexpected_error";

export interface ScheduledTaskSelfCheckMeta {
  /** Optional OS PID of the detached background job being monitored */
  pid?: number;
  /** Optional log or status file path for 1-command inspection */
  logPath?: string;
  /** Current self-check hop index (1-based) */
  attempt?: number;
  /** Maximum consecutive self-check hops before forcing a human-facing status wrap-up */
  maxAttempts?: number;
  /** ISO timestamp when the underlying background job originally started */
  jobStartedAt?: string;
  /** AI's estimated total remaining seconds when creating this check-in */
  estimatedSeconds?: number;
  /** Optional host compute slot kind this check-in is waiting for ("heavy" | "scan"). */
  waitForResource?: "heavy" | "scan";
  /** Optional auto-recovery category when created by Tedcub's turn resilience fallback. */
  recoveryKind?: ScheduledTaskRecoveryKind;
  /** Concise excerpt of the original user objective preserved across multi-hop recovery. */
  originObjective?: string;
  /** Concise interruption/failure reason from the previous attempt. */
  lastFailureReason?: string;
}

export interface ScheduledTask {
  id: string;
  title: string;
  mode: ScheduledTaskMode;
  purpose?: ScheduledTaskPurpose;
  selfCheckMeta?: ScheduledTaskSelfCheckMeta;
  roomId: string;
  roomName: string;
  personaId?: string;
  personaName?: string;
  personaAvatar?: string;
  prompt: string;
  kind: ScheduledTaskKind;
  runAt?: string;
  intervalSeconds?: number;
  cronExpr?: string;
  status: ScheduledTaskStatus;
  maxRuns?: number | null;
  runCount: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus?: "ok" | "error" | "skipped";
  lastResultPreview?: string;
  lastError?: string;
  viewedAt?: string | null;
  createdBy: "user" | "ai";
  /** Provenance of the scheduled wake. `fixedRoute` records whether the whitelist was required. */
  fixedRoute?: boolean;
  fromRoomId?: string;
  fromPersonaName?: string;
  routeChain?: string[];
  routeHop?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduledTaskInput {
  title?: string;
  mode?: ScheduledTaskMode;
  purpose?: ScheduledTaskPurpose;
  selfCheckMeta?: ScheduledTaskSelfCheckMeta;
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
  createdBy?: "user" | "ai";
  fixedRoute?: boolean;
  fromRoomId?: string;
  fromPersonaName?: string;
  routeChain?: string[];
  routeHop?: number;
}

export interface UpdateScheduledTaskPatch {
  title?: string;
  mode?: ScheduledTaskMode;
  purpose?: ScheduledTaskPurpose;
  selfCheckMeta?: ScheduledTaskSelfCheckMeta;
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
  fixedRoute?: boolean;
  fromRoomId?: string;
  fromPersonaName?: string;
  routeChain?: string[];
  routeHop?: number;
}

export interface InflightTurnRecord {
  roomId: string;
  runId: string;
  segmentId: string;
  userText: string;
  partialText: string;
  steps?: ExecutionStep[];
  plan?: TaskPlanStep[];
  personaId?: string;
  status: "running" | "interrupted";
  startedAt: number;
  updatedAt: number;
}

