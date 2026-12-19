import type {
  WorkflowGateKind,
  WorkflowReviewFinding,
  WorkflowRunState,
  WorkflowStageId,
} from "@chat-sop/sop-kernel/types";

export type WorkflowDeliveryStatus =
  | "not_ready"
  | "unmerged"
  | "merging"
  | "merged"
  | "merge_blocked"
  | "discarded";

export type WorkflowDeliveryPolicy = "auto_p2_then_merge" | "merge_only";

export interface WorkflowDeliveryP2Item {
  findingSummary: string;
  action: "fixed" | "deferred" | "skipped";
  note?: string;
}

export interface WorkflowDeliveryGitEvidence {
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
}

export interface WorkflowDeliveryState {
  status: WorkflowDeliveryStatus;
  policy: WorkflowDeliveryPolicy;
  approvedBy: "human" | null;
  approvedAt: string | null;
  mergeInstruction?: string | null;
  attemptId?: string;
  mergeStartedAt: string | null;
  mergedAt: string | null;
  targetBranch: string | null;
  gitEvidence?: WorkflowDeliveryGitEvidence;
  mergedCommits: string[];
  p2Handled: WorkflowDeliveryP2Item[];
  verificationSummary: string | null;
  blockedReason: string | null;
  summary: string | null;
  updatedAt: string;
  updatedBy: "system" | "human" | "project-bot";
}

export interface ResolvedWorkflowDelivery {
  delivery: WorkflowDeliveryState | null;
  effectiveStatus: WorkflowDeliveryStatus;
  isDerivedLegacy: boolean;
}

export interface WorkflowDeliveryUpdatedEventCompat {
  type: "workflow_delivery_updated";
  revision: number;
  runRevision?: number;
  runId: string;
  projectRoomId: string;
  delivery: WorkflowDeliveryState;
}

export const WORKFLOW_MERGE_RETRY_IDLE_MS = 5 * 60 * 1000;

export type WorkflowOverviewGroupBy = "project" | "time";

export type WorkflowOverviewStatusFilter =
  | "all"
  | "needs_human"
  | "unmerged"
  | "running"
  | "paused"
  | "done"
  | "ended";

export type WorkflowTimeBucketId = "today" | "yesterday" | "last7days" | "older";

export interface WorkflowRoomSummary {
  id: string;
  name?: string | null;
}

export interface WorkflowRailIndicator {
  tone: "needs_human" | "running" | null;
  needsHumanCount: number;
  runningCount: number;
}

export interface WorkflowOverviewCounts {
  all: number;
  needsHuman: number;
  unmerged: number;
  running: number;
  paused: number;
  done: number;
  ended: number;
}

export interface WorkflowProjectMeta {
  projectRoomId: string;
  projectName: string;
  projectSlug: string;
  archived: boolean;
}

export interface WorkflowRunDisplayMeta {
  displayTitle: string;
  title?: string;
  proposalTitle?: string;
  proposalId?: string;
  proposalPath?: string;
  shortRunId: string;
}

type WorkflowRunSemanticCompat = WorkflowRunState & {
  title?: unknown;
  proposalTitle?: unknown;
  displayTitle?: unknown;
  proposalPath?: unknown;
};

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function truncateUnicode(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, maxChars).join("");
}

/**
 * Client-side fallback matching backend deriveWorkflowShortTitle(task, proposalTitle).
 * Used when displaying legacy cached runs or mock runs that omit displayTitle.
 */
export function deriveClientWorkflowShortTitle(
  task: string,
  proposalTitle?: string,
): string {
  const normalizedProposal = readNonEmptyString(proposalTitle);
  const raw = typeof task === "string" ? task.trim() : "";
  if (raw) {
    let cleaned = raw.replace(/\r\n/g, "\n").trim();
    // Strip common leading boilerplate and proposal ID prefixes (repeat up to 3 times for stacked prefixes)
    for (let i = 0; i < 3; i += 1) {
      const next = cleaned
        .replace(
          /^(?:请|帮我|帮忙)?(?:立即|尽快|先)?(?:按|按照|基于|根据)?(?:实施|执行|落地|推进|开始|启动|处理|完成)?\s*(?:提案|方案)\s*(?:20\d{6}-\d{4}(?:-[a-zA-Z0-9._-]+)?)?\s*[:：\-—–、，,]?\s*/u,
          "",
        )
        .replace(
          /^(?:请|帮我|帮忙)(?:立即|尽快|先)?(?:实现|执行|实施|完成|处理)\s*[:：\-—–]?\s*/u,
          "",
        )
        .replace(
          /^(?:执行以下任务|实施以下任务|任务目标|目标|需求|开发任务|研发任务)\s*[:：\-—–]\s*/u,
          "",
        )
        .trim();
      if (next === cleaned) break;
      cleaned = next;
    }
    const firstClause = cleaned
      .split(/[\n。；;！!？?]/u)
      .map((part) => part.trim())
      .find((part) => part.length > 0);
    if (firstClause) {
      return truncateUnicode(firstClause.replace(/^[【\[（(]+|[】\]）)]+$/gu, "").trim() || firstClause, 24);
    }
  }
  if (normalizedProposal) {
    return truncateUnicode(normalizedProposal, 24);
  }
  return "";
}

export function resolveWorkflowDisplayMeta(run: WorkflowRunState): WorkflowRunDisplayMeta {
  const compat = run as WorkflowRunSemanticCompat;
  const title = readNonEmptyString(compat.title);
  const proposalTitle = readNonEmptyString(compat.proposalTitle);
  const serverDisplayTitle = readNonEmptyString(compat.displayTitle);
  const proposalPath = readNonEmptyString(compat.proposalPath);
  const proposalId = readNonEmptyString(run.proposalId);

  const displayTitle =
    serverDisplayTitle ||
    title ||
    deriveClientWorkflowShortTitle(run.task || "", proposalTitle) ||
    proposalTitle ||
    run.runId;

  const shortRunId = run.runId.length > 4 ? run.runId.slice(-4) : run.runId;

  return {
    displayTitle,
    title,
    proposalTitle,
    proposalId,
    proposalPath,
    shortRunId,
  };
}

export function formatWorkflowDisplayLabel(run: WorkflowRunState): string {
  const meta = resolveWorkflowDisplayMeta(run);
  const base = `《${meta.displayTitle}》（${run.runId}）`;
  if (meta.proposalTitle && meta.proposalTitle !== meta.displayTitle) {
    return `${base} · 提案《${meta.proposalTitle}》`;
  }
  return base;
}

export interface WorkflowProjectGroup {
  projectRoomId: string;
  projectName: string;
  projectSlug: string;
  archived: boolean;
  runs: WorkflowRunState[];
  needsHumanCount: number;
  runningCount: number;
  pausedCount: number;
  totalCount: number;
  latestUpdatedAt: string;
  groupPriority: number;
}

export interface WorkflowTimeGroup {
  bucket: WorkflowTimeBucketId;
  runs: WorkflowRunState[];
  needsHumanCount: number;
  runningCount: number;
}

export const DEFAULT_MAX_TOTAL_REPAIR_ROUNDS = 15;
export const DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS = 5;

export interface WorkflowBotSignoffCompat {
  decidedAt: string;
  round: number;
  gateId: string;
  summary: string;
}

export interface WorkflowConvergenceFuseInfo {
  totalRepairRounds: number;
  maxTotalRepairRounds: number;
  consecutiveStagnantBotInterventions: number;
  maxConsecutiveStagnantBotInterventions: number;
  triggered: boolean;
  reason: string | null;
  fuseSoftRetries: number;
  humanOnly: boolean;
}

type WorkflowRunOptionsCompat = {
  maxTotalRepairRounds?: unknown;
  maxConsecutiveStagnantBotInterventions?: unknown;
  maxBotInterventions?: unknown;
};

type WorkflowOperationalCountersCompat = {
  consecutiveStagnantBotInterventions?: unknown;
  botInterventionsUsed?: unknown;
};

type WorkflowGateAuthorityCompat = {
  mustEscalateToHuman?: boolean;
  convergenceFuseTriggered?: boolean;
  convergenceFuseReason?: string;
  fuseSoftRetries?: unknown;
  allowedBotChoices?: unknown;
  botInterventionsUsed?: unknown;
  maxBotInterventions?: unknown;
};

function normalizeNonNegativeIntField(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return null;
  }
  return Math.floor(val);
}

function normalizePositiveIntField(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 1) {
    return null;
  }
  return Math.floor(val);
}

export function getWorkflowConvergenceFuseInfo(
  run: WorkflowRunState,
): WorkflowConvergenceFuseInfo {
  const options = run.options as WorkflowRunOptionsCompat | undefined;
  const counters = run.operationalCounters as WorkflowOperationalCountersCompat | undefined;
  const authority = run.activeGate?.authority as WorkflowGateAuthorityCompat | undefined;

  const maxTotalRepairRounds =
    normalizePositiveIntField(options?.maxTotalRepairRounds) ??
    DEFAULT_MAX_TOTAL_REPAIR_ROUNDS;
  const maxConsecutiveStagnantBotInterventions =
    normalizePositiveIntField(options?.maxConsecutiveStagnantBotInterventions) ??
    DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS;
  const totalRepairRounds = normalizeNonNegativeIntField(run.currentRound) ?? 0;
  const consecutiveStagnantBotInterventions =
    normalizeNonNegativeIntField(counters?.consecutiveStagnantBotInterventions) ?? 0;
  const triggered = Boolean(
    run.status === "waiting_gate" && authority?.convergenceFuseTriggered,
  );
  const reason =
    typeof authority?.convergenceFuseReason === "string" &&
    authority.convergenceFuseReason.trim()
      ? authority.convergenceFuseReason.trim()
      : null;
  const fuseSoftRetries = normalizeNonNegativeIntField(authority?.fuseSoftRetries) ?? 0;
  const humanOnly = Boolean(run.activeGate?.humanOnly);

  return {
    totalRepairRounds,
    maxTotalRepairRounds,
    consecutiveStagnantBotInterventions,
    maxConsecutiveStagnantBotInterventions,
    triggered,
    reason,
    fuseSoftRetries,
    humanOnly,
  };
}

export function formatConvergenceFuseProgress(
  info: WorkflowConvergenceFuseInfo,
  isZh: boolean = true,
): string {
  return isZh
    ? `累计返修 ${info.totalRepairRounds}/${info.maxTotalRepairRounds} 轮 · 连续无进展干预 ${info.consecutiveStagnantBotInterventions}/${info.maxConsecutiveStagnantBotInterventions} 次`
    : `Repair ${info.totalRepairRounds}/${info.maxTotalRepairRounds} · Stagnant interventions ${info.consecutiveStagnantBotInterventions}/${info.maxConsecutiveStagnantBotInterventions}`;
}

export function formatConvergenceFuseReason(
  reason: string | null | undefined,
  isZh: boolean = true,
): string {
  switch (reason) {
    case "max_total_repair_rounds":
      return isZh ? "已达累计返修上限" : "Max total repair rounds reached";
    case "max_consecutive_stagnant_bot_interventions":
      return isZh
        ? "已达连续无进展干预上限"
        : "Max consecutive stagnant bot interventions reached";
    default:
      return (
        reason?.trim() ||
        (isZh ? "已触发防烧光收敛保险丝" : "Convergence fuse triggered")
      );
  }
}

const VALID_DELIVERY_STATUSES = new Set<WorkflowDeliveryStatus>([
  "not_ready",
  "unmerged",
  "merging",
  "merged",
  "merge_blocked",
  "discarded",
]);

const VALID_P2_ACTIONS = new Set<WorkflowDeliveryP2Item["action"]>([
  "fixed",
  "deferred",
  "skipped",
]);

function normalizeDeliveryState(raw: unknown): WorkflowDeliveryState | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.status !== "string" ||
    !VALID_DELIVERY_STATUSES.has(candidate.status as WorkflowDeliveryStatus)
  ) {
    return null;
  }
  const policy: WorkflowDeliveryPolicy =
    candidate.policy === "merge_only" ? "merge_only" : "auto_p2_then_merge";
  const approvedBy = candidate.approvedBy === "human" ? "human" : null;
  const approvedAt = typeof candidate.approvedAt === "string" ? candidate.approvedAt : null;
  const mergeInstruction =
    typeof candidate.mergeInstruction === "string"
      ? candidate.mergeInstruction
      : candidate.mergeInstruction === null
        ? null
        : undefined;
  const attemptId =
    typeof candidate.attemptId === "string" && candidate.attemptId.trim()
      ? candidate.attemptId.trim()
      : undefined;
  const mergeStartedAt =
    typeof candidate.mergeStartedAt === "string" ? candidate.mergeStartedAt : null;
  const mergedAt = typeof candidate.mergedAt === "string" ? candidate.mergedAt : null;
  const targetBranch =
    typeof candidate.targetBranch === "string" && candidate.targetBranch.trim()
      ? candidate.targetBranch.trim()
      : null;
  const mergedCommits = Array.isArray(candidate.mergedCommits)
    ? candidate.mergedCommits
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
    : [];
  const p2Handled: WorkflowDeliveryP2Item[] = Array.isArray(candidate.p2Handled)
    ? candidate.p2Handled.flatMap((entry): WorkflowDeliveryP2Item[] => {
        if (!entry || typeof entry !== "object") return [];
        const rec = entry as Record<string, unknown>;
        const findingSummary =
          typeof rec.findingSummary === "string" ? rec.findingSummary.trim() : "";
        if (!findingSummary) return [];
        const action: WorkflowDeliveryP2Item["action"] =
          typeof rec.action === "string" &&
          VALID_P2_ACTIONS.has(rec.action as WorkflowDeliveryP2Item["action"])
            ? (rec.action as WorkflowDeliveryP2Item["action"])
            : "deferred";
        const note = typeof rec.note === "string" && rec.note.trim() ? rec.note.trim() : undefined;
        return [{ findingSummary, action, ...(note ? { note } : {}) }];
      })
    : [];
  const verificationSummary =
    typeof candidate.verificationSummary === "string" && candidate.verificationSummary.trim()
      ? candidate.verificationSummary.trim()
      : null;
  const blockedReason =
    typeof candidate.blockedReason === "string" && candidate.blockedReason.trim()
      ? candidate.blockedReason.trim()
      : null;
  const summary =
    typeof candidate.summary === "string" && candidate.summary.trim()
      ? candidate.summary.trim()
      : null;
  const updatedAt = typeof candidate.updatedAt === "string" ? candidate.updatedAt : "";
  const updatedBy: WorkflowDeliveryState["updatedBy"] =
    candidate.updatedBy === "human" || candidate.updatedBy === "project-bot"
      ? candidate.updatedBy
      : "system";

  let gitEvidence: WorkflowDeliveryGitEvidence | undefined;
  if (candidate.gitEvidence && typeof candidate.gitEvidence === "object") {
    const rawEv = candidate.gitEvidence as Record<string, unknown>;
    const targetTip = typeof rawEv.targetTip === "string" ? rawEv.targetTip.trim() : "";
    if (targetTip) {
      const files: WorkflowDeliveryGitEvidence["files"] = Array.isArray(rawEv.files)
        ? rawEv.files.flatMap((entry): WorkflowDeliveryGitEvidence["files"] => {
            if (!entry || typeof entry !== "object") return [];
            const rec = entry as Record<string, unknown>;
            if (typeof rec.path !== "string" || !rec.path) return [];
            const blob =
              rec.blob === null ? null : typeof rec.blob === "string" ? rec.blob : null;
            const mode =
              rec.mode === "100644" || rec.mode === "100755" ? rec.mode : undefined;
            const role =
              rec.role === "backend" || rec.role === "frontend" ? rec.role : undefined;
            return [
              {
                path: rec.path,
                blob,
                ...(mode ? { mode } : {}),
                ...(role ? { role } : {}),
              },
            ];
          })
        : [];
      gitEvidence = {
        targetTip,
        ...(typeof rawEv.complete === "boolean" ? { complete: rawEv.complete } : {}),
        ...(typeof rawEv.truncated === "boolean" ? { truncated: rawEv.truncated } : {}),
        ...(typeof rawEv.fileCount === "number" && Number.isFinite(rawEv.fileCount)
          ? { fileCount: rawEv.fileCount }
          : {}),
        ...(typeof rawEv.byteCount === "number" && Number.isFinite(rawEv.byteCount)
          ? { byteCount: rawEv.byteCount }
          : {}),
        files,
      };
    }
  }

  return {
    status: candidate.status as WorkflowDeliveryStatus,
    policy,
    approvedBy,
    approvedAt,
    ...(mergeInstruction !== undefined ? { mergeInstruction } : {}),
    ...(attemptId ? { attemptId } : {}),
    mergeStartedAt,
    mergedAt,
    targetBranch,
    ...(gitEvidence ? { gitEvidence } : {}),
    mergedCommits,
    p2Handled,
    verificationSummary,
    blockedReason,
    summary,
    updatedAt,
    updatedBy,
  };
}

/**
 * Reads explicit delivery state from run.finalReview.delivery (contract primary path),
 * with a read-only fallback to top-level run.delivery for forward/backward compatibility.
 */
export function getExplicitWorkflowDelivery(run: WorkflowRunState): WorkflowDeliveryState | null {
  const fromFinalReview = (
    run.finalReview as
      | (WorkflowRunState["finalReview"] & { delivery?: unknown })
      | undefined
  )?.delivery;
  const parsedFinalReview = normalizeDeliveryState(fromFinalReview);
  if (parsedFinalReview) return parsedFinalReview;

  const fromTopLevel = (run as WorkflowRunState & { delivery?: unknown }).delivery;
  return normalizeDeliveryState(fromTopLevel);
}

/**
 * Pure read-time derivation for legacy run.yaml records missing explicit delivery state.
 * Never mutates the input run object.
 */
export function deriveLegacyDeliveryStatus(status: WorkflowRunState["status"]): WorkflowDeliveryStatus {
  switch (status) {
    case "awaiting_final_review":
    case "done":
      return "unmerged";
    case "stopped":
    case "failed":
      return "discarded";
    case "pending":
    case "running":
    case "waiting_gate":
    case "paused":
    default:
      return "not_ready";
  }
}

export function resolveWorkflowDeliveryState(run: WorkflowRunState): ResolvedWorkflowDelivery {
  const explicit = getExplicitWorkflowDelivery(run);
  if (explicit) {
    return {
      delivery: explicit,
      effectiveStatus: explicit.status,
      isDerivedLegacy: false,
    };
  }
  return {
    delivery: null,
    effectiveStatus: deriveLegacyDeliveryStatus(run.status),
    isDerivedLegacy: true,
  };
}

export function isWorkflowDeliveryUnmerged(run: WorkflowRunState): boolean {
  return resolveWorkflowDeliveryState(run).effectiveStatus === "unmerged";
}

export function isWorkflowDeliveryBlocked(run: WorkflowRunState): boolean {
  return resolveWorkflowDeliveryState(run).effectiveStatus === "merge_blocked";
}

export function isWorkflowDeliveryMerging(run: WorkflowRunState): boolean {
  return resolveWorkflowDeliveryState(run).effectiveStatus === "merging";
}

export function getWorkflowMergeIdleElapsedMs(
  run: WorkflowRunState,
  nowMs: number = Date.now(),
): number | null {
  const { delivery, effectiveStatus } = resolveWorkflowDeliveryState(run);
  if (effectiveStatus !== "merging") return null;
  const refIso = delivery?.updatedAt || delivery?.mergeStartedAt || run.updatedAt;
  const refMs = Date.parse(refIso || "");
  if (!Number.isFinite(refMs)) return null;
  return Math.max(0, nowMs - refMs);
}

export function canRetryWorkflowMerge(
  run: WorkflowRunState,
  nowMs: number = Date.now(),
): boolean {
  const { delivery, effectiveStatus } = resolveWorkflowDeliveryState(run);
  if (delivery?.approvedBy !== "human") return false;
  // 证据不完整或被截断时 Runner 固定复用旧证据必然核验失败（503 GIT_VERIFY_FAILED），
  // 此时禁用「重试 Bot 合入」，引导走「标记已手动合入」人工登记。
  const evidence = delivery?.gitEvidence;
  if (evidence && (evidence.truncated === true || evidence.complete === false)) return false;
  if (effectiveStatus === "merge_blocked") return true;
  if (effectiveStatus !== "merging") return false;
  const elapsed = getWorkflowMergeIdleElapsedMs(run, nowMs);
  return elapsed !== null && elapsed >= WORKFLOW_MERGE_RETRY_IDLE_MS;
}

/**
 * Returns only P2 findings from the latest review round (empty list if no reviews).
 */
export function getLatestReviewP2Findings(run: WorkflowRunState): WorkflowReviewFinding[] {
  const latest = run.reviews[run.reviews.length - 1];
  if (!latest || !Array.isArray(latest.findings)) return [];
  return latest.findings.filter((f) => f.severity === "P2");
}

export function getWorkflowBotSignoff(
  run: WorkflowRunState,
): WorkflowBotSignoffCompat | null {
  const raw = (
    run.finalReview as
      | (WorkflowRunState["finalReview"] & { botSignoff?: unknown })
      | undefined
  )?.botSignoff;
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<WorkflowBotSignoffCompat>;
  const summary = typeof candidate.summary === "string" ? candidate.summary.trim() : "";
  if (!summary) return null;
  return {
    decidedAt: typeof candidate.decidedAt === "string" ? candidate.decidedAt : "",
    round:
      typeof candidate.round === "number" && Number.isFinite(candidate.round)
        ? Math.floor(candidate.round)
        : 0,
    gateId: typeof candidate.gateId === "string" ? candidate.gateId : "",
    summary,
  };
}

export const WORKFLOW_STAGE_ORDER: readonly WorkflowStageId[] = [
  "research",
  "backend",
  "frontend",
  "review",
  "summary",
];

export const WORKFLOW_TIME_BUCKET_ORDER: readonly WorkflowTimeBucketId[] = [
  "today",
  "yesterday",
  "last7days",
  "older",
];

export function isWorkflowNeedsHuman(run: WorkflowRunState): boolean {
  return (
    (run.status === "waiting_gate" && Boolean(run.activeGate?.humanOnly)) ||
    run.status === "awaiting_final_review"
  );
}

export function isWorkflowRunningOrAutoGate(run: WorkflowRunState): boolean {
  return (
    run.status === "running" ||
    (run.status === "waiting_gate" && !run.activeGate?.humanOnly)
  );
}

export function isWorkflowEnded(run: WorkflowRunState): boolean {
  return run.status === "stopped" || run.status === "failed";
}

export function workflowRunPriority(run: WorkflowRunState): number {
  if (run.status === "waiting_gate" && run.activeGate?.humanOnly) return 0;
  if (run.status === "awaiting_final_review") return 1;
  if (run.status === "waiting_gate") return 2;
  if (run.status === "running" || run.status === "pending") return 3;
  if (run.status === "paused") return 4;
  return 5;
}

function effectiveTimestamp(run: WorkflowRunState): string {
  return run.updatedAt || run.createdAt || "";
}

function compareTimestampDesc(aTs: string, bTs: string): number {
  const aMs = Date.parse(aTs);
  const bMs = Date.parse(bTs);
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (aValid && bValid && aMs !== bMs) {
    return bMs - aMs;
  }
  if (aValid !== bValid) {
    return aValid ? -1 : 1;
  }
  return bTs.localeCompare(aTs);
}

export function compareWorkflowRuns(a: WorkflowRunState, b: WorkflowRunState): number {
  const pa = workflowRunPriority(a);
  const pb = workflowRunPriority(b);
  if (pa !== pb) return pa - pb;
  const tsDiff = compareTimestampDesc(effectiveTimestamp(a), effectiveTimestamp(b));
  if (tsDiff !== 0) return tsDiff;
  return b.runId.localeCompare(a.runId);
}

export function computeWorkflowRailIndicator(
  runs: readonly WorkflowRunState[],
): WorkflowRailIndicator {
  let needsHumanCount = 0;
  let runningCount = 0;
  for (const run of runs) {
    if (isWorkflowNeedsHuman(run)) {
      needsHumanCount += 1;
    } else if (isWorkflowRunningOrAutoGate(run)) {
      runningCount += 1;
    }
  }
  const tone =
    needsHumanCount > 0 ? "needs_human" : runningCount > 0 ? "running" : null;
  return { tone, needsHumanCount, runningCount };
}

export function computeWorkflowOverviewCounts(
  runs: readonly WorkflowRunState[],
): WorkflowOverviewCounts {
  const counts: WorkflowOverviewCounts = {
    all: runs.length,
    needsHuman: 0,
    unmerged: 0,
    running: 0,
    paused: 0,
    done: 0,
    ended: 0,
  };
  for (const run of runs) {
    if (isWorkflowDeliveryUnmerged(run)) {
      counts.unmerged += 1;
    }
    if (isWorkflowNeedsHuman(run)) {
      counts.needsHuman += 1;
    } else if (isWorkflowRunningOrAutoGate(run) || run.status === "pending") {
      counts.running += 1;
    } else if (run.status === "paused") {
      counts.paused += 1;
    } else if (run.status === "done") {
      counts.done += 1;
    } else if (isWorkflowEnded(run)) {
      counts.ended += 1;
    }
  }
  return counts;
}

export function buildRoomsByIdMap(
  rooms: readonly WorkflowRoomSummary[],
): Map<string, WorkflowRoomSummary> {
  const map = new Map<string, WorkflowRoomSummary>();
  for (const room of rooms) {
    map.set(room.id, room);
  }
  return map;
}

export function resolveWorkflowProjectMeta(
  run: WorkflowRunState,
  roomsById: ReadonlyMap<string, WorkflowRoomSummary>,
): WorkflowProjectMeta {
  const room = roomsById.get(run.projectRoomId);
  const fallbackName = run.projectSlug?.trim() || run.projectRoomId;
  if (room) {
    return {
      projectRoomId: run.projectRoomId,
      projectName: room.name?.trim() || fallbackName,
      projectSlug: run.projectSlug || "",
      archived: false,
    };
  }
  return {
    projectRoomId: run.projectRoomId,
    projectName: fallbackName,
    projectSlug: run.projectSlug || "",
    archived: true,
  };
}

export function matchesWorkflowStatusFilter(
  run: WorkflowRunState,
  statusFilter: WorkflowOverviewStatusFilter,
): boolean {
  switch (statusFilter) {
    case "all":
      return true;
    case "needs_human":
      return isWorkflowNeedsHuman(run);
    case "unmerged":
      return isWorkflowDeliveryUnmerged(run);
    case "running":
      return isWorkflowRunningOrAutoGate(run) || run.status === "pending";
    case "paused":
      return run.status === "paused";
    case "done":
      return run.status === "done";
    case "ended":
      return isWorkflowEnded(run);
  }
}

export function filterWorkflowRuns(
  runs: readonly WorkflowRunState[],
  options: {
    statusFilter: WorkflowOverviewStatusFilter;
    query: string;
    roomsById: ReadonlyMap<string, WorkflowRoomSummary>;
  },
): WorkflowRunState[] {
  const tokens = options.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return runs.filter((run) => {
    if (!matchesWorkflowStatusFilter(run, options.statusFilter)) {
      return false;
    }
    if (tokens.length === 0) return true;
    const meta = resolveWorkflowProjectMeta(run, options.roomsById);
    const displayMeta = resolveWorkflowDisplayMeta(run);
    const haystack = [
      displayMeta.displayTitle,
      displayMeta.title || "",
      displayMeta.proposalTitle || "",
      meta.projectName,
      run.projectSlug,
      run.projectRoomId,
      run.task,
      run.proposalId || "",
      run.runId,
    ]
      .join("\n")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

function projectGroupPriority(group: {
  needsHumanCount: number;
  runningCount: number;
  pausedCount: number;
}): number {
  if (group.needsHumanCount > 0) return 0;
  if (group.runningCount > 0) return 1;
  if (group.pausedCount > 0) return 2;
  return 3;
}

export function groupWorkflowRunsByProject(
  runs: readonly WorkflowRunState[],
  roomsById: ReadonlyMap<string, WorkflowRoomSummary>,
): WorkflowProjectGroup[] {
  const byProject = new Map<string, WorkflowRunState[]>();
  for (const run of runs) {
    const list = byProject.get(run.projectRoomId);
    if (list) {
      list.push(run);
    } else {
      byProject.set(run.projectRoomId, [run]);
    }
  }

  const groups: WorkflowProjectGroup[] = [];
  for (const [projectRoomId, groupRuns] of byProject.entries()) {
    const sortedRuns = groupRuns.slice().sort(compareWorkflowRuns);
    const sample = sortedRuns[0];
    const meta = resolveWorkflowProjectMeta(sample, roomsById);

    let needsHumanCount = 0;
    let runningCount = 0;
    let pausedCount = 0;
    let latestUpdatedAt = "";

    for (const run of sortedRuns) {
      if (isWorkflowNeedsHuman(run)) {
        needsHumanCount += 1;
      } else if (isWorkflowRunningOrAutoGate(run) || run.status === "pending") {
        runningCount += 1;
      } else if (run.status === "paused") {
        pausedCount += 1;
      }
      const ts = effectiveTimestamp(run);
      if (!latestUpdatedAt || compareTimestampDesc(ts, latestUpdatedAt) < 0) {
        latestUpdatedAt = ts;
      }
    }

    groups.push({
      projectRoomId,
      projectName: meta.projectName,
      projectSlug: meta.projectSlug,
      archived: meta.archived,
      runs: sortedRuns,
      needsHumanCount,
      runningCount,
      pausedCount,
      totalCount: sortedRuns.length,
      latestUpdatedAt,
      groupPriority: projectGroupPriority({ needsHumanCount, runningCount, pausedCount }),
    });
  }

  groups.sort((a, b) => {
    if (a.groupPriority !== b.groupPriority) {
      return a.groupPriority - b.groupPriority;
    }
    const tsDiff = compareTimestampDesc(a.latestUpdatedAt, b.latestUpdatedAt);
    if (tsDiff !== 0) return tsDiff;
    return a.projectName.localeCompare(b.projectName);
  });

  return groups;
}

export function classifyWorkflowTimeBucket(
  timestampIso: string | undefined | null,
  nowMs: number = Date.now(),
): WorkflowTimeBucketId {
  if (!timestampIso) return "older";
  const ts = Date.parse(timestampIso);
  if (!Number.isFinite(ts)) return "older";
  const nowDate = new Date(nowMs);
  const todayStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const yesterdayStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1,
  ).getTime();
  const last7DaysStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 6,
  ).getTime();

  if (ts >= todayStart) return "today";
  if (ts >= yesterdayStart) return "yesterday";
  if (ts >= last7DaysStart) return "last7days";
  return "older";
}

export function groupWorkflowRunsByTime(
  runs: readonly WorkflowRunState[],
  nowMs: number = Date.now(),
): WorkflowTimeGroup[] {
  const buckets = new Map<WorkflowTimeBucketId, WorkflowRunState[]>();
  for (const run of runs) {
    const bucket = classifyWorkflowTimeBucket(effectiveTimestamp(run), nowMs);
    const list = buckets.get(bucket);
    if (list) {
      list.push(run);
    } else {
      buckets.set(bucket, [run]);
    }
  }

  const groups: WorkflowTimeGroup[] = [];
  for (const bucket of WORKFLOW_TIME_BUCKET_ORDER) {
    const bucketRuns = buckets.get(bucket);
    if (!bucketRuns || bucketRuns.length === 0) continue;
    const sortedRuns = bucketRuns.slice().sort((a, b) => {
      const tsDiff = compareTimestampDesc(effectiveTimestamp(a), effectiveTimestamp(b));
      if (tsDiff !== 0) return tsDiff;
      return compareWorkflowRuns(a, b);
    });
    let needsHumanCount = 0;
    let runningCount = 0;
    for (const run of sortedRuns) {
      if (isWorkflowNeedsHuman(run)) {
        needsHumanCount += 1;
      } else if (isWorkflowRunningOrAutoGate(run) || run.status === "pending") {
        runningCount += 1;
      }
    }
    groups.push({
      bucket,
      runs: sortedRuns,
      needsHumanCount,
      runningCount,
    });
  }
  return groups;
}

export function formatWorkflowTimeBucketLabel(
  bucket: WorkflowTimeBucketId,
  isZh: boolean,
): string {
  switch (bucket) {
    case "today":
      return isZh ? "今天" : "Today";
    case "yesterday":
      return isZh ? "昨天" : "Yesterday";
    case "last7days":
      return isZh ? "近 7 天" : "Last 7 Days";
    case "older":
      return isZh ? "更早" : "Older";
  }
}

export function describeWorkflowCurrentStageAndRound(
  run: WorkflowRunState,
  isZh: boolean = true,
): string {
  const maxRounds = run.options?.maxRounds ?? 0;
  const roundPart =
    maxRounds > 0
      ? isZh
        ? `第 ${run.currentRound}/${maxRounds} 轮`
        : `Round ${run.currentRound}/${maxRounds}`
      : isZh
        ? `第 ${run.currentRound} 轮`
        : `Round ${run.currentRound}`;

  if (run.status === "awaiting_final_review") {
    const roundsDone = Math.max(run.currentRound, run.reviews.length);
    const hasBotSignoff = Boolean(getWorkflowBotSignoff(run));
    if (roundsDone > 0) {
      if (hasBotSignoff) {
        return isZh
          ? `待提交前总审 · Bot 已把关 · 共 ${roundsDone} 轮`
          : `Final Review · Bot Signed Off · ${roundsDone} round${roundsDone > 1 ? "s" : ""}`;
      }
      return isZh
        ? `待提交前总审 · 共 ${roundsDone} 轮`
        : `Final Review · ${roundsDone} round${roundsDone > 1 ? "s" : ""}`;
    }
    if (hasBotSignoff) {
      return isZh ? "待提交前总审 · Bot 已把关" : "Final Review · Bot Signed Off";
    }
    return isZh ? "待提交前总审" : "Final Review";
  }

  if (run.status === "done") {
    const roundsDone = Math.max(run.currentRound, run.reviews.length);
    if (roundsDone > 0) {
      return isZh
        ? `已完成 · 共 ${roundsDone} 轮`
        : `Done · ${roundsDone} round${roundsDone > 1 ? "s" : ""}`;
    }
    return isZh ? "已完成" : "Done";
  }

  if (run.status === "waiting_gate") {
    const fuseInfo = getWorkflowConvergenceFuseInfo(run);
    const gateKind = run.activeGate?.gateKind as
      | (WorkflowGateKind | "host_verification" | "bot_intervention")
      | undefined;
    const authority = run.activeGate?.authority as WorkflowGateAuthorityCompat | undefined;
    const isHumanOnly = Boolean(run.activeGate?.humanOnly || authority?.mustEscalateToHuman);

    if (fuseInfo.triggered && !isHumanOnly) {
      return isZh
        ? `防烧光收口审查中 · ${formatConvergenceFuseProgress(fuseInfo, true)}`
        : `Convergence Fuse Review · ${formatConvergenceFuseProgress(fuseInfo, false)}`;
    }
    if (gateKind === "host_verification") {
      const hostLabel = isZh ? "待宿主验证" : "Host Verification";
      return `${hostLabel} · ${roundPart}`;
    }
    if (gateKind === "bot_intervention") {
      const counters = run.operationalCounters as WorkflowOperationalCountersCompat | undefined;
      const options = run.options as WorkflowRunOptionsCompat | undefined;
      const max =
        normalizeNonNegativeIntField(authority?.maxBotInterventions) ??
        normalizeNonNegativeIntField(options?.maxBotInterventions) ??
        5;
      const used =
        normalizeNonNegativeIntField(authority?.botInterventionsUsed) ??
        normalizeNonNegativeIntField(counters?.botInterventionsUsed) ??
        0;
      if (isHumanOnly) {
        const escalatedLabel = isZh
          ? `干预已升级主人（已用 ${used}/${max} 次）`
          : `Escalated to Human (${used}/${max})`;
        return `${escalatedLabel} · ${roundPart}`;
      }
      const current = max > 0 ? Math.min(used + 1, max) : 0;
      const botLabel =
        max > 0 && used < max
          ? isZh
            ? `项目 bot 诊断干预中（第 ${current}/${max} 次）`
            : `Bot Intervening (${current}/${max})`
          : isZh
            ? "项目 Bot 自主把关"
            : "Project Bot Autonomy";
      return `${botLabel} · ${roundPart}`;
    }
    if (isHumanOnly) {
      return isZh ? `待主人处理 · ${roundPart}` : `Awaiting Human · ${roundPart}`;
    }
    return isZh
      ? `项目 Bot 自主把关 · ${formatConvergenceFuseProgress(fuseInfo, true)}`
      : `Project Bot Autonomy · ${formatConvergenceFuseProgress(fuseInfo, false)}`;
  }

  let stageLabel = "";
  switch (run.currentStage) {
    case "research":
      stageLabel = isZh ? "前期调研" : "Research";
      break;
    case "dev": {
      const skipB = Boolean(run.options?.skipBackend) || run.stages.backend?.status === "skipped";
      const skipF = Boolean(run.options?.skipFrontend) || run.stages.frontend?.status === "skipped";
      if (!skipB && !skipF) {
        stageLabel = isZh ? "后端 / 前端并行" : "Backend / Frontend Parallel";
      } else if (!skipB) {
        stageLabel = isZh ? "后端开发" : "Backend Dev";
      } else if (!skipF) {
        stageLabel = isZh ? "前端开发" : "Frontend Dev";
      } else {
        stageLabel = isZh ? "研发阶段" : "Development";
      }
      break;
    }
    case "review":
      stageLabel = isZh ? "独立审阅" : "Independent Review";
      break;
    case "repair": {
      const fuseInfo = getWorkflowConvergenceFuseInfo(run);
      return isZh
        ? `定向返修 · ${formatConvergenceFuseProgress(fuseInfo, true)}`
        : `Targeted Repair · ${formatConvergenceFuseProgress(fuseInfo, false)}`;
    }
    case "summary":
      stageLabel = isZh ? "提交前总结" : "Pre-Commit Summary";
      break;
    default: {
      if (run.status === "paused") {
        stageLabel = isZh ? "已暂停" : "Paused";
      } else if (run.status === "stopped") {
        stageLabel = isZh ? "已停止" : "Stopped";
      } else if (run.status === "failed") {
        stageLabel = isZh ? "执行失败" : "Failed";
      } else {
        stageLabel = isZh ? "准备中" : "Pending";
      }
      break;
    }
  }

  return `${stageLabel} · ${roundPart}`;
}

export interface WorkflowStageLiveSnapshot {
  runId: string;
  stage: WorkflowStageId;
  subRoomId: string;
  status: "running" | "waiting_approval";
  liveText?: string;
  activeStepTitle?: string;
  startedAt: number;
}

export function mergeWorkflowStageLivePatch(
  prev: WorkflowStageLiveSnapshot | undefined,
  incoming: WorkflowStageLiveSnapshot,
): WorkflowStageLiveSnapshot {
  const isSameExecution =
    prev !== undefined &&
    prev.subRoomId === incoming.subRoomId &&
    prev.startedAt === incoming.startedAt;
  return {
    runId: incoming.runId,
    stage: incoming.stage,
    subRoomId: incoming.subRoomId,
    status: incoming.status,
    liveText:
      incoming.liveText !== undefined
        ? incoming.liveText
        : isSameExecution
          ? prev.liveText
          : undefined,
    activeStepTitle:
      incoming.activeStepTitle !== undefined
        ? incoming.activeStepTitle
        : isSameExecution
          ? prev.activeStepTitle
          : undefined,
    startedAt: incoming.startedAt,
  };
}

function parseTimestampMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isIncomingRevisionStale(
  existing: WorkflowRunState | undefined,
  incoming: WorkflowRunState,
): boolean {
  if (!existing) return false;
  const existingRev = typeof existing.revision === "number" ? existing.revision : null;
  const incomingRev = typeof incoming.revision === "number" ? incoming.revision : null;
  if (existingRev !== null && incomingRev !== null) {
    if (incomingRev < existingRev) return true;
    if (incomingRev > existingRev) return false;
  }
  const existingUpdatedMs = parseTimestampMs(existing.updatedAt);
  const incomingUpdatedMs = parseTimestampMs(incoming.updatedAt);
  if (existingUpdatedMs !== null && incomingUpdatedMs !== null) {
    return incomingUpdatedMs < existingUpdatedMs;
  }
  return false;
}

/** Merge a single workflow_run_updated event without letting an older revision clobber newer state. */
export function mergeWorkflowRunByRevision(
  prev: readonly WorkflowRunState[],
  incoming: WorkflowRunState,
): WorkflowRunState[] {
  const idx = prev.findIndex((r) => r.runId === incoming.runId);
  if (idx === -1) return [incoming, ...prev];
  if (isIncomingRevisionStale(prev[idx], incoming)) {
    return prev.slice();
  }
  const next = prev.slice();
  next[idx] = incoming;
  return next;
}

/**
 * Apply an incremental workflow_delivery_updated SSE event while respecting per-run revision ordering.
 * Contract v2: only ev.runRevision may be compared against or written onto run.revision; global ev.revision
 * must never be written onto a single run. Events missing runRevision trigger a full refresh instead.
 */
export function mergeWorkflowDeliveryEventByRevision(
  prev: readonly WorkflowRunState[],
  ev: WorkflowDeliveryUpdatedEventCompat,
): { runs: WorkflowRunState[]; matched: boolean; needsRefresh: boolean } {
  const idx = prev.findIndex((r) => r.runId === ev.runId);
  if (idx === -1) {
    return { runs: prev.slice(), matched: false, needsRefresh: true };
  }
  const incomingRunRev =
    typeof ev.runRevision === "number" && Number.isFinite(ev.runRevision)
      ? ev.runRevision
      : null;
  if (incomingRunRev === null) {
    return { runs: prev.slice(), matched: true, needsRefresh: true };
  }
  const existing = prev[idx];
  const existingRev = typeof existing.revision === "number" ? existing.revision : null;
  if (existingRev !== null && incomingRunRev < existingRev) {
    return { runs: prev.slice(), matched: true, needsRefresh: false };
  }
  const normalizedDelivery = normalizeDeliveryState(ev.delivery);
  if (!normalizedDelivery) {
    return { runs: prev.slice(), matched: true, needsRefresh: false };
  }
  const existingDelivery = getExplicitWorkflowDelivery(existing);
  if (existingRev !== null && incomingRunRev === existingRev && existingDelivery) {
    const existingMs = parseTimestampMs(existingDelivery.updatedAt);
    const incomingMs = parseTimestampMs(normalizedDelivery.updatedAt);
    if (existingMs !== null && incomingMs !== null && incomingMs < existingMs) {
      return { runs: prev.slice(), matched: true, needsRefresh: false };
    }
  }
  const nextFinalReview = {
    ...existing.finalReview,
    delivery: normalizedDelivery,
  } as WorkflowRunState["finalReview"];
  const nextStatus: WorkflowRunState["status"] =
    existing.status === "awaiting_final_review" &&
    (normalizedDelivery.status === "merging" ||
      normalizedDelivery.status === "merge_blocked" ||
      normalizedDelivery.status === "merged" ||
      normalizedDelivery.status === "discarded")
      ? "done"
      : existing.status;
  const nextRun: WorkflowRunState = {
    ...existing,
    revision:
      existingRev !== null
        ? Math.max(existingRev, incomingRunRev)
        : incomingRunRev,
    status: nextStatus,
    currentStage: nextStatus === "done" ? null : existing.currentStage,
    updatedAt: normalizedDelivery.updatedAt || existing.updatedAt,
    finalReview: nextFinalReview,
  };
  const next = prev.slice();
  next[idx] = nextRun;
  return { runs: next, matched: true, needsRefresh: false };
}

/**
 * Merge a snapshot list by runId without dropping runs already received via SSE
 * when an older HTTP snapshot arrives late, keeping the newer version per runId.
 */
export function mergeWorkflowRunsSnapshotByRevision(
  prev: readonly WorkflowRunState[],
  incoming: readonly WorkflowRunState[],
): WorkflowRunState[] {
  if (prev.length === 0) return incoming.slice();

  const mergedIncoming = new Map<string, WorkflowRunState>();
  for (const run of incoming) {
    const seen = mergedIncoming.get(run.runId);
    if (!seen || !isIncomingRevisionStale(seen, run)) {
      mergedIncoming.set(run.runId, run);
    }
  }

  const prevById = new Map<string, WorkflowRunState>();
  const retainedFromPrev: WorkflowRunState[] = [];
  for (const run of prev) {
    prevById.set(run.runId, run);
    if (!mergedIncoming.has(run.runId)) {
      retainedFromPrev.push(run);
    }
  }

  const mergedFromIncoming: WorkflowRunState[] = [];
  for (const run of mergedIncoming.values()) {
    const existing = prevById.get(run.runId);
    mergedFromIncoming.push(isIncomingRevisionStale(existing, run) ? existing! : run);
  }

  return [...retainedFromPrev, ...mergedFromIncoming];
}
