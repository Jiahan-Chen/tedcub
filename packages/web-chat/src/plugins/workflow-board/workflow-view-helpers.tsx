import React from "react";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock,
  GitMerge,
  Loader2,
  PauseCircle,
  XCircle,
} from "lucide-react";
import type {
  FindingCategory,
  RunWorktreesResponse,
  VirtualRoom,
  WorkflowBotInterventionRecord,
  WorkflowBotInterventionTrigger,
  WorkflowBotInterventionVerification,
  WorkflowContractMirrorRecord,
  WorkflowDeliveryP2Item,
  WorkflowDeliveryState,
  WorkflowDeliveryStatus,
  WorkflowGateAuthority,
  WorkflowGateChoice,
  WorkflowGateKind,
  WorkflowGateState,
  WorkflowInterventionEdit,
  WorkflowInterventionRole,
  WorkflowInterventionTests,
  WorkflowLongTaskRecord,
  WorkflowOperationalCounters,
  WorkflowReviewFinding,
  WorkflowReviewRecord,
  WorkflowRunOptions,
  WorkflowRunState,
  WorkflowStageId,
  WorkflowStageRuntimeState,
} from "../../api";
import {
  DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS,
  DEFAULT_MAX_TOTAL_REPAIR_ROUNDS,
  WORKFLOW_MERGE_RETRY_IDLE_MS,
  WORKFLOW_STAGE_ORDER,
  canRetryWorkflowMerge,
  formatConvergenceFuseProgress,
  formatConvergenceFuseReason,
  getExplicitWorkflowDelivery,
  getLatestReviewP2Findings,
  getWorkflowBotSignoff,
  getWorkflowConvergenceFuseInfo,
  getWorkflowMergeIdleElapsedMs,
  isWorkflowDeliveryBlocked,
  isWorkflowDeliveryMerging,
  isWorkflowDeliveryUnmerged,
  resolveWorkflowDeliveryState,
  type ResolvedWorkflowDelivery,
  type WorkflowBotSignoffCompat,
  type WorkflowConvergenceFuseInfo,
} from "../../utils/workflow-overview-model";

export {
  DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS,
  DEFAULT_MAX_TOTAL_REPAIR_ROUNDS,
  WORKFLOW_MERGE_RETRY_IDLE_MS,
  canRetryWorkflowMerge,
  formatConvergenceFuseProgress,
  formatConvergenceFuseReason,
  getExplicitWorkflowDelivery,
  getLatestReviewP2Findings,
  getWorkflowBotSignoff,
  getWorkflowConvergenceFuseInfo,
  getWorkflowMergeIdleElapsedMs,
  isWorkflowDeliveryBlocked,
  isWorkflowDeliveryMerging,
  isWorkflowDeliveryUnmerged,
  resolveWorkflowDeliveryState,
  type ResolvedWorkflowDelivery,
  type WorkflowBotSignoffCompat,
  type WorkflowConvergenceFuseInfo,
};

export interface WorkflowStageLivePatch {
  runId: string;
  stage: WorkflowStageId;
  subRoomId: string;
  status: "running" | "waiting_approval";
  liveText?: string;
  activeStepTitle?: string;
  startedAt: number;
}

export const ACTIVE_WORKFLOW_STATUSES = new Set([
  "running",
  "waiting_gate",
  "awaiting_final_review",
  "paused",
]);

export const STAGE_META: Record<
  WorkflowStageId,
  { label: string; shortLabel: string; shortDesc: string }
> = {
  research: { label: "前期调研", shortLabel: "调研", shortDesc: "只读摸排与接口契约" },
  backend: { label: "后端开发", shortLabel: "后端", shortDesc: "独立 worktree 编码与单测" },
  frontend: { label: "前端开发", shortLabel: "前端", shortDesc: "独立 worktree 编码与构建" },
  review: { label: "独立审阅", shortLabel: "审阅", shortDesc: "只读核查与结构化返修" },
  summary: { label: "提交前总结", shortLabel: "总结", shortDesc: "重叠扫描与总审报告" },
};

export function formatDurationMs(ms?: number): string {
  if (!ms || ms < 0) return "--";
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return `${mins}m${rem}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h${remMins}m`;
}

export function formatRelativeTimestamp(
  iso?: string | null,
  nowMs: number = Date.now(),
  isZh: boolean = true,
): string {
  if (!iso) return "--";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "--";
  const diffMs = Math.max(0, nowMs - ts);
  const sec = Math.floor(diffMs / 1000);
  if (sec < 45) return isZh ? "刚刚" : "just now";
  const mins = Math.floor(sec / 60);
  if (mins < 60) return isZh ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return isZh ? `${hrs} 小时前` : `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return isZh ? `${days} 天前` : `${days}d ago`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function runStatusBadge(
  status: WorkflowRunState["status"],
  activeGate?: WorkflowGateState | null,
): {
  label: string;
  className: string;
} {
  switch (status) {
    case "running":
      return { label: "执行中", className: "bg-sky-50 text-sky-700 border-sky-200" };
    case "waiting_gate": {
      const isHumanOnly = Boolean(
        activeGate?.humanOnly || activeGate?.authority?.mustEscalateToHuman,
      );
      if (isConvergenceFuseTriggeredGate(activeGate) && !isHumanOnly) {
        return {
          label: "防烧光收口审查中",
          className: "bg-slate-100 text-slate-700 border-slate-300",
        };
      }
      if (isBotInterventionGate(activeGate)) {
        return isHumanOnly
          ? { label: "待主人处理", className: "bg-rose-50 text-rose-700 border-rose-200" }
          : { label: "项目 Bot 自主把关", className: "bg-sky-50 text-sky-700 border-sky-200" };
      }
      if (activeGate && !isHumanOnly) {
        return {
          label: "项目 Bot 自主把关",
          className: "bg-sky-50 text-sky-700 border-sky-200",
        };
      }
      return { label: "待主人处理", className: "bg-rose-50 text-rose-700 border-rose-200" };
    }
    case "awaiting_final_review":
      return { label: "待提交前总审", className: "bg-amber-50 text-amber-800 border-amber-200" };
    case "paused":
      return { label: "已暂停", className: "bg-slate-100 text-slate-700 border-slate-200" };
    case "done":
      return { label: "已完成", className: "bg-emerald-50 text-emerald-700 border-emerald-200" };
    case "stopped":
      return { label: "已停止", className: "bg-slate-100 text-slate-600 border-slate-200" };
    case "failed":
      return { label: "失败", className: "bg-red-50 text-red-700 border-red-200" };
    default:
      return { label: status, className: "bg-slate-50 text-slate-600 border-slate-200" };
  }
}

export function stageStatusVisual(
  status: WorkflowStageRuntimeState["status"],
  queueReason?: string | null,
  size: "sm" | "xs" = "sm",
): {
  label: string;
  badgeClass: string;
  pillClass: string;
  icon: React.ReactNode;
} {
  const iconCls = size === "xs" ? "h-3 w-3 shrink-0" : "h-3.5 w-3.5 shrink-0";
  if (status === "running" && queueReason) {
    return {
      label: "并发排队中",
      badgeClass: "bg-amber-50 text-amber-700 border-amber-200",
      pillClass: "border-amber-200 bg-amber-50/90 text-amber-800",
      icon: <Clock className={`${iconCls} text-amber-600`} />,
    };
  }
  switch (status) {
    case "running":
      return {
        label: "运行中",
        badgeClass: "bg-sky-50 text-sky-700 border-sky-200",
        pillClass: "border-sky-200 bg-sky-50 text-sky-800",
        icon: <Loader2 className={`${iconCls} animate-spin text-sky-600`} />,
      };
    case "awaiting_repair":
      return {
        label: "待返修",
        badgeClass: "bg-amber-50 text-amber-700 border-amber-200",
        pillClass: "border-amber-200 bg-amber-50 text-amber-800",
        icon: <Clock className={`${iconCls} text-amber-600`} />,
      };
    case "done":
      return {
        label: "已完成",
        badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
        pillClass: "border-emerald-200 bg-emerald-50/80 text-emerald-800",
        icon: <CheckCircle2 className={`${iconCls} text-emerald-600`} />,
      };
    case "failed":
      return {
        label: "失败",
        badgeClass: "bg-red-50 text-red-700 border-red-200",
        pillClass: "border-red-200 bg-red-50 text-red-700",
        icon: <XCircle className={`${iconCls} text-red-600`} />,
      };
    case "skipped":
      return {
        label: "已跳过",
        badgeClass: "bg-slate-50 text-slate-500 border-slate-200",
        pillClass: "border-slate-200/80 bg-slate-50 text-slate-400",
        icon: <PauseCircle className={`${iconCls} text-slate-400`} />,
      };
    default:
      return {
        label: "待启动",
        badgeClass: "bg-slate-50 text-slate-500 border-slate-200",
        pillClass: "border-slate-200/80 bg-white text-slate-500",
        icon: <Clock className={`${iconCls} text-slate-400`} />,
      };
  }
}

export function getLatestReviewCounts(run: WorkflowRunState): {
  latestReview: WorkflowReviewRecord | null;
  p0Count: number;
  p1Count: number;
  p2Count: number;
} {
  const latestReview = run.reviews[run.reviews.length - 1] || null;
  if (!latestReview) {
    return { latestReview: null, p0Count: 0, p1Count: 0, p2Count: 0 };
  }
  let p0Count = 0;
  let p1Count = 0;
  let p2Count = 0;
  for (const f of latestReview.findings) {
    if (f.severity === "P0") p0Count += 1;
    else if (f.severity === "P1") p1Count += 1;
    else if (f.severity === "P2") p2Count += 1;
  }
  return { latestReview, p0Count, p1Count, p2Count };
}

export type WorkflowGateKindCompat =
  | WorkflowGateKind
  | "host_verification"
  | "bot_intervention";
export type WorkflowGateChoiceCompat = WorkflowGateChoice | "re-review" | "escalate";
export type FindingCategoryCompat = FindingCategory | "environment_blocker";

export const HOST_VERIFICATION_READY_HINT_ZH = "代码已就绪，仅待宿主机或外部验证证据";
export const HOST_VERIFICATION_READY_HINT_EN =
  "Code is ready; awaiting host or external verification evidence";

export interface HostVerificationQuotaInfo {
  used: number;
  max: number;
  remaining: number;
  exhausted: boolean;
  humanTakeover: boolean;
}

export interface BotInterventionQuotaInfo {
  used: number;
  max: number;
  remaining: number;
  current: number;
  exhausted: boolean;
  humanTakeover: boolean;
}

export function isHostVerificationGate(
  gate: WorkflowGateState | null | undefined,
): boolean {
  const kind = gate?.gateKind as WorkflowGateKindCompat | undefined;
  return kind === "host_verification";
}

export function isBotInterventionGate(
  gate: WorkflowGateState | null | undefined,
): boolean {
  const kind = gate?.gateKind as WorkflowGateKindCompat | undefined;
  return kind === "bot_intervention";
}

export function isConvergenceFuseTriggeredGate(
  gate: WorkflowGateState | null | undefined,
): boolean {
  const authority = gate?.authority as
    | { convergenceFuseTriggered?: boolean }
    | undefined;
  return Boolean(authority?.convergenceFuseTriggered);
}

export function isRunWaitingHostVerification(run: WorkflowRunState): boolean {
  return run.status === "waiting_gate" && isHostVerificationGate(run.activeGate);
}

export function isRunWaitingBotIntervention(run: WorkflowRunState): boolean {
  return run.status === "waiting_gate" && isBotInterventionGate(run.activeGate);
}

export function isEnvironmentBlockerFinding(finding: WorkflowReviewFinding): boolean {
  const category = finding.category as FindingCategoryCompat | undefined;
  return category === "environment_blocker";
}

export function getGateAllowedChoices(
  gate: WorkflowGateState | null | undefined,
): WorkflowGateChoiceCompat[] {
  if (!gate || !Array.isArray(gate.allowedChoices)) return [];
  const raw: ReadonlyArray<WorkflowGateChoiceCompat> = gate.allowedChoices;
  if (isHostVerificationGate(gate)) {
    return raw.filter((choice) => choice !== "fix-all");
  }
  return [...raw];
}

type HostVerificationAuthorityFields = {
  botAutoHostReReviewsUsed?: number;
  maxBotAutoHostReReviews?: number;
  botAutoHostReReviewsRemaining?: number;
};

type HostVerificationCounterFields = {
  botAutoHostReReviewsUsed?: number;
};

type HostVerificationOptionFields = {
  maxBotAutoHostReReviews?: number;
};

type BotInterventionAuthorityFields = {
  botInterventionsUsed?: number;
  maxBotInterventions?: number;
  botInterventionsRemaining?: number;
};

type BotInterventionCounterFields = {
  botInterventionsUsed?: number;
};

type BotInterventionOptionFields = {
  maxBotInterventions?: number;
};

type BotInterventionGateFields = {
  interventionTriggers?: WorkflowBotInterventionTrigger[];
  rootCauseReport?: string;
};

type BotInterventionRunFields = {
  botInterventions?: WorkflowBotInterventionRecord[];
  contractMirrors?: WorkflowContractMirrorRecord[];
};

function normalizeNonNegativeInt(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return null;
  }
  return Math.floor(val);
}

export function getHostVerificationQuota(run: WorkflowRunState): HostVerificationQuotaInfo {
  const authority: (WorkflowGateAuthority & HostVerificationAuthorityFields) | undefined =
    run.activeGate?.authority;
  const counters: (WorkflowOperationalCounters & HostVerificationCounterFields) | undefined =
    run.operationalCounters;
  const options: (WorkflowRunOptions & HostVerificationOptionFields) | undefined = run.options;

  const max =
    normalizeNonNegativeInt(authority?.maxBotAutoHostReReviews) ??
    normalizeNonNegativeInt(options?.maxBotAutoHostReReviews) ??
    5;
  const used =
    normalizeNonNegativeInt(authority?.botAutoHostReReviewsUsed) ??
    normalizeNonNegativeInt(counters?.botAutoHostReReviewsUsed) ??
    0;
  const remaining =
    normalizeNonNegativeInt(authority?.botAutoHostReReviewsRemaining) ??
    Math.max(0, max - used);

  const humanTakeover = Boolean(
    run.activeGate?.humanOnly || authority?.mustEscalateToHuman,
  );
  const exhausted = max === 0 || remaining === 0 || used >= max;

  return {
    used,
    max,
    remaining,
    exhausted,
    humanTakeover,
  };
}

export function getBotInterventionQuota(run: WorkflowRunState): BotInterventionQuotaInfo {
  const authority: (WorkflowGateAuthority & BotInterventionAuthorityFields) | undefined =
    run.activeGate?.authority;
  const counters: (WorkflowOperationalCounters & BotInterventionCounterFields) | undefined =
    run.operationalCounters;
  const options: (WorkflowRunOptions & BotInterventionOptionFields) | undefined = run.options;

  const max =
    normalizeNonNegativeInt(authority?.maxBotInterventions) ??
    normalizeNonNegativeInt(options?.maxBotInterventions) ??
    5;
  const used =
    normalizeNonNegativeInt(authority?.botInterventionsUsed) ??
    normalizeNonNegativeInt(counters?.botInterventionsUsed) ??
    0;
  const remaining =
    normalizeNonNegativeInt(authority?.botInterventionsRemaining) ??
    Math.max(0, max - used);
  const current = max > 0 ? Math.min(used + 1, max) : 0;

  const humanTakeover = Boolean(
    run.activeGate?.humanOnly || authority?.mustEscalateToHuman,
  );
  const exhausted = max === 0 || remaining === 0 || used >= max;

  return {
    used,
    max,
    remaining,
    current,
    exhausted,
    humanTakeover,
  };
}

export function formatBotInterventionBadgeLabel(
  quota: BotInterventionQuotaInfo,
  isZh: boolean = true,
): string {
  if (quota.humanTakeover) {
    return isZh
      ? `干预已升级主人（已用 ${quota.used}/${quota.max} 次）`
      : `Escalated to Human (${quota.used}/${quota.max} used)`;
  }
  if (quota.max > 0 && !quota.exhausted) {
    return isZh
      ? `项目 bot 诊断干预中（第 ${quota.current}/${quota.max} 次）`
      : `Bot Intervening (${quota.current}/${quota.max})`;
  }
  return isZh ? "项目 Bot 自主把关" : "Project Bot Autonomy";
}

export function getBotInterventions(run: WorkflowRunState): WorkflowBotInterventionRecord[] {
  const records = (run as WorkflowRunState & BotInterventionRunFields).botInterventions;
  return Array.isArray(records) ? records : [];
}

export function getGateInterventionVerification(
  run: WorkflowRunState,
  gateId?: string | null,
): WorkflowBotInterventionVerification | null {
  const targetGateId = gateId ?? run.activeGate?.gateId ?? null;
  if (!targetGateId) return null;
  const record = getBotInterventions(run).find((item) => item.gateId === targetGateId);
  return record?.verification ?? null;
}

export function isInterventionVerificationPassed(
  verification: WorkflowBotInterventionVerification | null | undefined,
): verification is WorkflowBotInterventionVerification {
  return Boolean(
    verification &&
      verification.status === "passed" &&
      Array.isArray(verification.files) &&
      verification.files.length > 0 &&
      Array.isArray(verification.checks) &&
      verification.checks.length > 0 &&
      verification.checks.every((check) => check.passed && check.testsPassed > 0),
  );
}

export function getActiveInterventionWorktreeRoles(
  run: WorkflowRunState,
): WorkflowInterventionRole[] {
  if (!run.options?.useWorktree) return [];
  const roles: WorkflowInterventionRole[] = [];
  if (run.worktrees?.backend?.status === "active") roles.push("backend");
  if (run.worktrees?.frontend?.status === "active") roles.push("frontend");
  return roles;
}

const NODE_TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;

export function parseInterventionTestFileList(raw: string): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    files.push(trimmed);
  }
  return files;
}

export function validateInterventionPrepareInput(input: {
  edits: readonly WorkflowInterventionEdit[];
  testsRaw: Record<WorkflowInterventionRole, string>;
  activeRoles: readonly WorkflowInterventionRole[];
}):
  | {
      ok: true;
      edits: WorkflowInterventionEdit[];
      tests: WorkflowInterventionTests;
    }
  | { ok: false; error: string } {
  if (input.activeRoles.length === 0) {
    return {
      ok: false,
      error: "当前运行没有活跃的隔离工作树，无法执行受控直接替换，请选择定向返修。",
    };
  }
  if (!Array.isArray(input.edits) || input.edits.length === 0 || input.edits.length > 8) {
    return { ok: false, error: "受控直接修复需要 1 至 8 项文件替换。" };
  }
  const normalizedEdits: WorkflowInterventionEdit[] = [];
  const touchedRoles = new Set<WorkflowInterventionRole>();
  for (let i = 0; i < input.edits.length; i += 1) {
    const edit = input.edits[i];
    const indexLabel = `第 ${i + 1} 项替换`;
    if (edit.role !== "backend" && edit.role !== "frontend") {
      return { ok: false, error: `${indexLabel}的角色无效。` };
    }
    if (!input.activeRoles.includes(edit.role)) {
      return {
        ok: false,
        error: `${indexLabel}目标端（${edit.role}）当前没有活跃的隔离工作树。`,
      };
    }
    const file = edit.file.trim();
    if (!file) {
      return { ok: false, error: `${indexLabel}缺少仓库内相对文件路径。` };
    }
    if (!edit.before.length) {
      return { ok: false, error: `${indexLabel}的待替换原文本不能为空。` };
    }
    if (edit.before === edit.after) {
      return { ok: false, error: `${indexLabel}的替换后文本必须与原文本不同。` };
    }
    if (edit.before.length + edit.after.length > 128_000) {
      return { ok: false, error: `${indexLabel}的文本长度超出 128,000 字符上限。` };
    }
    touchedRoles.add(edit.role);
    normalizedEdits.push({
      role: edit.role,
      file,
      before: edit.before,
      after: edit.after,
    });
  }

  const tests: WorkflowInterventionTests = {};
  for (const role of touchedRoles) {
    const files = parseInterventionTestFileList(input.testsRaw[role] || "");
    if (files.length === 0 || files.length > 8) {
      return {
        ok: false,
        error: `${role === "backend" ? "后端" : "前端"}端需要填写 1 至 8 个定向测试文件路径。`,
      };
    }
    const invalidFile = files.find((file) => !NODE_TEST_FILE_PATTERN.test(file));
    if (invalidFile) {
      return {
        ok: false,
        error: `定向测试文件无效（仅接受 .test/.spec 的 js/ts/jsx/tsx 文件）：${invalidFile}`,
      };
    }
    tests[role] = files;
  }

  return { ok: true, edits: normalizedEdits, tests };
}

export function getContractMirrors(run: WorkflowRunState): WorkflowContractMirrorRecord[] {
  const records = (run as WorkflowRunState & BotInterventionRunFields).contractMirrors;
  return Array.isArray(records) ? records : [];
}

export function getGateInterventionTriggers(
  gate: WorkflowGateState | null | undefined,
): WorkflowBotInterventionTrigger[] {
  const triggers = (gate as (WorkflowGateState & BotInterventionGateFields) | null | undefined)
    ?.interventionTriggers;
  return Array.isArray(triggers) ? triggers : [];
}

export function getGateRootCauseReport(
  gate: WorkflowGateState | null | undefined,
): string | null {
  const report = (gate as (WorkflowGateState & BotInterventionGateFields) | null | undefined)
    ?.rootCauseReport;
  return typeof report === "string" && report.trim() ? report.trim() : null;
}

export function formatBotInterventionTriggerLabel(
  trigger: WorkflowBotInterventionTrigger,
  isZh: boolean = true,
): string {
  switch (trigger) {
    case "stagnant":
      return isZh ? "连续停滞" : "Stagnant";
    case "persistent_blocker":
      return isZh ? "同位久修未消" : "Persistent Blocker";
    case "consecutive_regressions":
      return isZh ? "连续真回归" : "Consecutive Regressions";
    case "auto_round_threshold":
      return isZh ? "达到干预预警轮次" : "Auto Round Threshold";
    case "manual_pause":
      return isZh ? "Bot 主动暂停介入" : "Manual Pause";
    case "quota_exhausted":
      return isZh ? "干预额度耗尽" : "Quota Exhausted";
    case "security_overreach":
      return isZh ? "安全越权拦截" : "Security Overreach";
    default:
      return String(trigger);
  }
}

export type WorkflowLongTaskIsolationModeCompat = "bwrap" | "host-native";

type LongTaskIsolationFields = {
  isolationMode?: WorkflowLongTaskIsolationModeCompat;
};

export function getLongTaskIsolationMode(
  task: WorkflowLongTaskRecord,
): WorkflowLongTaskIsolationModeCompat {
  const mode = (task as WorkflowLongTaskRecord & LongTaskIsolationFields).isolationMode;
  return mode === "host-native" ? "host-native" : "bwrap";
}

export function longTaskIsolationBadge(task: WorkflowLongTaskRecord): {
  mode: WorkflowLongTaskIsolationModeCompat;
  label: string;
  className: string;
  title: string;
} {
  const mode = getLongTaskIsolationMode(task);
  if (mode === "host-native") {
    return {
      mode,
      label: "宿主机直跑",
      className: "bg-amber-100 text-amber-800",
      title: "隔离模式：宿主机直跑 (host-native)",
    };
  }
  return {
    mode,
    label: "bwrap 沙盒",
    className: "bg-slate-100 text-slate-600",
    title: "隔离模式：bwrap 沙盒 (bwrap)",
  };
}

export function getActiveLiveStagesForRun(
  run: WorkflowRunState,
  liveStageByKey: Record<string, WorkflowStageLivePatch>,
): Array<{ stageId: WorkflowStageId; patch: WorkflowStageLivePatch }> {
  if (run.status !== "running") return [];
  const active: Array<{ stageId: WorkflowStageId; patch: WorkflowStageLivePatch }> = [];
  for (const stageId of WORKFLOW_STAGE_ORDER) {
    const st = run.stages[stageId];
    if (!st || st.status !== "running" || st.queueReason) continue;
    const patch = liveStageByKey[`${run.runId}:${stageId}`];
    if (patch) {
      active.push({ stageId, patch });
    }
  }
  return active;
}

export function formatDeliveryLocalTime(
  iso: string | null | undefined,
  isZh: boolean = true,
): string {
  if (!iso) return isZh ? "未知时间" : "Unknown time";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleString(isZh ? "zh-CN" : "en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return iso;
  }
}

export function shortCommitHash(hash: string): string {
  const trimmed = hash.trim();
  return trimmed.length > 7 ? trimmed.slice(0, 7) : trimmed;
}

export function deliveryStatusBadge(
  resolved: ResolvedWorkflowDelivery,
  isZh: boolean = true,
): {
  status: WorkflowDeliveryStatus;
  label: string;
  className: string;
  title: string;
  spinning: boolean;
  icon: React.ReactNode;
} {
  const { effectiveStatus: status, delivery, isDerivedLegacy } = resolved;
  switch (status) {
    case "not_ready":
      return {
        status,
        label: isZh ? "研发中" : "In Dev",
        className: "border-slate-200 bg-slate-50 text-slate-600",
        title: isZh ? "流水线尚未到达提交前总审" : "Pipeline has not reached final review yet",
        spinning: false,
        icon: <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />,
      };
    case "unmerged":
      return {
        status,
        label: isZh ? "待合入" : "Unmerged",
        className: "border-amber-300 bg-amber-50 text-amber-800",
        title: !isDerivedLegacy
          ? isZh
            ? "代码尚未合入主分支，等待批准或手工回写"
            : "Changes are not yet merged into the target branch"
          : isZh
            ? "历史记录缺少交付回执，请人工核对主分支状态后再决定是否合入"
            : "Legacy run lacks a delivery receipt; verify target branch before merging",
        spinning: false,
        icon: <GitMerge className="h-3 w-3 shrink-0" aria-hidden="true" />,
      };
    case "merging":
      return {
        status,
        label: isZh ? "Bot 合入中" : "Bot Merging",
        className: "border-sky-300 bg-sky-50 text-sky-700",
        title: delivery?.mergeStartedAt
          ? isZh
            ? `项目 Bot 合入中（开始于 ${formatDeliveryLocalTime(delivery.mergeStartedAt, true)}）`
            : `Project Bot merging (started ${formatDeliveryLocalTime(delivery.mergeStartedAt, false)})`
          : isZh
            ? "项目 Bot 正在评估 P2、验证并合入本地主分支"
            : "Project Bot is evaluating P2, verifying, and merging locally",
        spinning: true,
        icon: <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />,
      };
    case "merged": {
      const firstCommit = delivery?.mergedCommits?.[0];
      const branch = delivery?.targetBranch || null;
      let label: string;
      if (firstCommit) {
        const ref = branch ? `${branch}@${shortCommitHash(firstCommit)}` : shortCommitHash(firstCommit);
        const extra =
          (delivery?.mergedCommits.length ?? 0) > 1
            ? ` +${delivery!.mergedCommits.length - 1}`
            : "";
        label = isZh ? `已合入 ${ref}${extra}` : `Merged ${ref}${extra}`;
      } else {
        label = isZh ? "人工标记已合入" : "Merged (Manual)";
      }
      const p2Count = delivery?.p2Handled?.length ?? 0;
      const fixedCount =
        delivery?.p2Handled?.filter((item) => item.action === "fixed").length ?? 0;
      const timePart = delivery?.mergedAt
        ? isZh
          ? `合入时间：${formatDeliveryLocalTime(delivery.mergedAt, true)}`
          : `Merged at: ${formatDeliveryLocalTime(delivery.mergedAt, false)}`
        : isZh
          ? "人工标记已合入，未提供提交哈希"
          : "Manually marked merged (no commit hash provided)";
      const p2Part =
        p2Count > 0
          ? isZh
            ? ` · P2 处置 ${p2Count} 项（已修复 ${fixedCount}）`
            : ` · ${p2Count} P2 handled (${fixedCount} fixed)`
          : "";
      return {
        status,
        label,
        className: "border-emerald-300 bg-emerald-50 text-emerald-700",
        title: `${timePart}${p2Part}`,
        spinning: false,
        icon: <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />,
      };
    }
    case "merge_blocked":
      return {
        status,
        label: isZh ? "合入受阻" : "Merge Blocked",
        className: "border-rose-300 bg-rose-50 text-rose-700",
        title:
          delivery?.blockedReason ||
          (isZh ? "合入遇到冲突、验证失败或超边界问题，需主人处理" : "Merge blocked; review required"),
        spinning: false,
        icon: <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />,
      };
    case "discarded":
      return {
        status,
        label: isZh ? "已归档不合入" : "Archived (Not Merged)",
        className: "border-slate-200 bg-slate-100 text-slate-600",
        title: isZh ? "已明确归档不合入主分支" : "Archived without merging",
        spinning: false,
        icon: <Archive className="h-3 w-3 shrink-0" aria-hidden="true" />,
      };
  }
}

export function formatDeliveryP2ActionBadge(
  action: WorkflowDeliveryP2Item["action"],
  isZh: boolean = true,
): { label: string; className: string } {
  switch (action) {
    case "fixed":
      return {
        label: isZh ? "已顺手修复" : "Fixed",
        className: "border-emerald-200 bg-emerald-50 text-emerald-700",
      };
    case "deferred":
      return {
        label: isZh ? "延后记录" : "Deferred",
        className: "border-amber-200 bg-amber-50 text-amber-800",
      };
    case "skipped":
      return {
        label: isZh ? "跳过" : "Skipped",
        className: "border-slate-200 bg-slate-100 text-slate-600",
      };
  }
}

/**
 * Contract rule: only hint manual verification when probe succeeded, at least one
 * worktree exists on disk, and every reported worktree exists AND is merged_cleanable.
 * Empty list, missing directory, or failed probe must NEVER imply merged.
 */
export function areAllExistingWorktreesMergedCleanable(
  snapshot: RunWorktreesResponse | null | undefined,
  probeFailed: boolean = false,
): boolean {
  if (probeFailed || !snapshot || !Array.isArray(snapshot.items) || snapshot.items.length === 0) {
    return false;
  }
  return snapshot.items.every(
    (item) => item.exists === true && item.healthState === "merged_cleanable",
  );
}

const COMMIT_HASH_RE = /^[0-9a-fA-F]{4,64}$/;
export const MAX_DELIVERY_COMMITS = 16;
export const MAX_DELIVERY_BRANCH_LENGTH = 255;
export const MAX_DELIVERY_TEXT_LENGTH = 4000;

export function validateDeliveryTextInput(
  raw: string,
  fieldLabel: string,
  maxLength: number = MAX_DELIVERY_TEXT_LENGTH,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw.includes("\0")) {
    return {
      ok: false,
      error: `${fieldLabel}不能包含非法 NUL 字符`,
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      error: `${fieldLabel}不能超过 ${maxLength} 个字符（当前 ${trimmed.length} 字符）`,
    };
  }
  return { ok: true, value: trimmed };
}

export function parseManualMergedCommitsInput(raw: string):
  | { ok: true; commits: string[] }
  | { ok: false; error: string } {
  if (raw.includes("\0")) {
    return {
      ok: false,
      error: "提交哈希不能包含非法 NUL 字符",
    };
  }
  const tokens = raw
    .split(/[\s,，;；]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return { ok: true, commits: [] };
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!COMMIT_HASH_RE.test(token)) {
      return {
        ok: false,
        error: `无效的提交哈希「${token}」：仅支持 4–64 位十六进制哈希（可留空直接标记）`,
      };
    }
    const lower = token.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(token);
      if (unique.length > MAX_DELIVERY_COMMITS) {
        return {
          ok: false,
          error: `提交哈希最多提供 ${MAX_DELIVERY_COMMITS} 个（当前超出限制）`,
        };
      }
    }
  }
  return { ok: true, commits: unique };
}

export function extractErrorHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const candidate = err as { status?: unknown; statusCode?: unknown };
  const raw = candidate.status ?? candidate.statusCode;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return undefined;
}

export function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const candidate = err as { code?: unknown; payload?: { code?: unknown } };
  if (typeof candidate.code === "string" && candidate.code.trim()) return candidate.code.trim();
  if (typeof candidate.payload?.code === "string" && candidate.payload.code.trim()) {
    return candidate.payload.code.trim();
  }
  return undefined;
}

export function extractErrorRooms(err: unknown): VirtualRoom[] | null {
  if (!err || typeof err !== "object") return null;
  const candidate = err as { rooms?: unknown; payload?: { rooms?: unknown } };
  const rooms = candidate.rooms ?? candidate.payload?.rooms;
  return Array.isArray(rooms) ? (rooms as VirtualRoom[]) : null;
}

export function shouldRefreshOnDeliveryError(
  statusCode: number | undefined,
  code: string | undefined,
): boolean {
  return (
    statusCode === 409 ||
    code === "DELIVERY_WAKE_FAILED" ||
    code === "GIT_VERIFY_FAILED"
  );
}

export function formatDeliveryActionErrorMessage(
  errOrRes: { code?: string; message?: string; statusCode?: number } | unknown,
  isZh: boolean = true,
): string {
  const code = extractErrorCode(errOrRes);
  const payloadMessage =
    errOrRes &&
    typeof errOrRes === "object" &&
    "payload" in errOrRes &&
    (errOrRes as { payload?: { message?: unknown } }).payload &&
    typeof (errOrRes as { payload?: { message?: unknown } }).payload?.message === "string"
      ? ((errOrRes as { payload: { message: string } }).payload.message).trim()
      : "";
  if (payloadMessage) return payloadMessage;
  const rawMessage =
    errOrRes instanceof Error
      ? errOrRes.message
      : errOrRes &&
          typeof errOrRes === "object" &&
          "message" in errOrRes &&
          typeof (errOrRes as { message?: unknown }).message === "string"
        ? (errOrRes as { message: string }).message
        : "";
  const trimmedRaw = rawMessage.trim();
  const looksRawTechnical =
    !trimmedRaw ||
    trimmedRaw.startsWith("{") ||
    trimmedRaw.startsWith("[") ||
    /^HTTP\s+\d+$/i.test(trimmedRaw);
  if (!looksRawTechnical) return trimmedRaw;
  switch (code) {
    case "MERGE_IN_PROGRESS":
      return isZh
        ? "项目 Bot 正在合入中，已自动刷新最新状态，请勿重复提交。"
        : "Merge is already in progress. Refreshed to latest state.";
    case "MERGE_RETRY_NOT_READY":
      return isZh
        ? "当前尚不满足重试条件（未达静默阈值或母房仍忙），请稍后再试。"
        : "Retry is not ready yet (idle threshold not met or project room is busy).";
    case "WORKTREE_BUSY":
      return isZh
        ? "合入进行中，暂不允许清理 worktree。"
        : "Cannot clean up worktrees while merge is in progress.";
    case "INVALID_DELIVERY_STATE":
      return isZh
        ? "当前交付状态不允许该操作，已刷新最新状态。"
        : "Action not allowed in the current delivery state. Refreshed.";
    case "STALE_DELIVERY_REPORT":
      return isZh
        ? "交付授权版本已变更，已自动刷新最新状态。"
        : "Delivery authorization attempt has changed. Refreshed.";
    case "INVALID_COMMIT":
      return isZh
        ? "提交哈希格式不合法或无法在仓库中解析，请核对后重试。"
        : "Invalid or unresolvable commit hash.";
    case "BLOCK_REASON_REQUIRED":
      return isZh
        ? "请提供合入受阻原因。"
        : "Blocked reason is required.";
    case "DELIVERY_NOT_APPROVED":
      return isZh
        ? "需要先经主人授权才能执行该合入操作。"
        : "Owner approval is required before merging.";
    case "DELIVERY_FORBIDDEN":
      return isZh
        ? "无权操作该工作流的交付状态。"
        : "Not authorized to update delivery state for this run.";
    case "DELIVERY_WAKE_FAILED":
      return isZh
        ? "项目母房当前不可用或唤醒失败，已刷新最新状态，请稍后重试。"
        : "Failed to wake the project room. Refreshed to latest state.";
    case "GIT_VERIFY_FAILED":
      return isZh
        ? "Git 证据采集或回执核验未能完整通过，已刷新最新状态，请先核对本地分支状态后按需人工登记。"
        : "Git evidence capture or receipt verification failed. Refreshed to latest state.";
    default:
      return isZh ? "操作失败，请刷新后重试。" : "Operation failed. Please refresh and try again.";
  }
}
