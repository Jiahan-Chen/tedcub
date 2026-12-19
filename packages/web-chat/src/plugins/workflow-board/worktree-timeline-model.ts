import type {
  WorkflowRunState,
  WorkflowRunStatus,
  WorkflowWorktreeArchiveFields,
  WorkflowWorktreeArchiveSummary,
  WorktreeItem,
  WorktreeOrphan,
  WorktreeProjectSnapshot,
  WorktreeRole,
} from "../../api";
import { resolveWorkflowDisplayMeta } from "../../utils/workflow-overview-model";

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

const TERMINAL_RUN_STATUSES = new Set<WorkflowRunStatus>([
  "done",
  "stopped",
  "failed",
]);

export type WorktreeTimeRange =
  | "today"
  | "week"
  | "month"
  | "last30days"
  | "all"
  | { month: string };

export type WorktreeArchiveBadgeKind =
  | "merged_archived"
  | "aborted_archived"
  | "done_unverified_merge"
  | "cleaned_archived";

export interface WorktreeArchiveBadge {
  kind: WorktreeArchiveBadgeKind;
  label: string;
  badgeClass: string;
  detail?: string;
}

export type WorktreeTimelineRoleState = "live" | "archived" | "unknown_probe";

export type WorktreeTimelineBucketId =
  | "today"
  | "yesterday"
  | "earlier_this_week"
  | "earlier_this_month"
  | "unknown"
  | `month:${string}`;

export interface WorktreeTimelineRoleEntry {
  key: string;
  runId: string;
  role: WorktreeRole;
  branch: string;
  path: string;
  baseCommit: string;
  state: WorktreeTimelineRoleState;
  liveItem: WorktreeItem | null;
  cleanedAt?: string;
  archiveSummary?: WorkflowWorktreeArchiveSummary;
  archiveBadge: WorktreeArchiveBadge | null;
  probeNote?: string;
}

export interface WorktreeRoleProbeResolution {
  state: WorktreeTimelineRoleState;
  liveItem: WorktreeItem | null;
  cleanedAt?: string;
  archiveSummary?: WorkflowWorktreeArchiveSummary;
  archiveBadge: WorktreeArchiveBadge | null;
  probeNote?: string;
}

export interface WorktreeTimelineRunEntry {
  runId: string;
  run: WorkflowRunState | null;
  displayTitle: string;
  proposalTitle?: string;
  proposalId?: string;
  projectRoomId: string;
  projectSlug: string;
  projectRoot: string;
  runStatus: WorkflowRunStatus;
  createdAt: string | null;
  createdAtMs: number | null;
  updatedAt: string | null;
  finalizedAt: string | null;
  latestCleanedAt: string | null;
  bucketId: WorktreeTimelineBucketId;
  roles: WorktreeTimelineRoleEntry[];
  hasLiveRole: boolean;
  canCleanRun: boolean;
}

export interface WorktreeTimelineBucket {
  id: WorktreeTimelineBucketId;
  label: string;
  entries: WorktreeTimelineRunEntry[];
  worktreeCount: number;
  runCount: number;
}

export interface WorktreeTimelineStats {
  totalWorktrees: number;
  totalRuns: number;
  running: number;
  awaitingMerge: number;
  cleanable: number;
  attention: number;
  archived: number;
  unknownProbe: number;
}

export interface WorktreeTimelineProjectOption {
  projectSlug: string;
  projectRoot: string;
  runCount: number;
}

export interface WorktreeTimelineOrphanProject {
  projectRoot: string;
  projectSlug: string;
  orphans: WorktreeOrphan[];
}

export interface WorktreeTimelineSnapshotMeta {
  loaded?: boolean;
  stale?: boolean;
  error?: string | null;
}

export interface WorktreeTimelineFilters {
  range: WorktreeTimeRange;
  projectSlug?: string;
  keyword?: string;
  snapshotMeta?: WorktreeTimelineSnapshotMeta;
  isZh?: boolean;
}

export interface WorktreeTimelineModel {
  buckets: WorktreeTimelineBucket[];
  entries: WorktreeTimelineRunEntry[];
  stats: WorktreeTimelineStats;
  availableMonths: string[];
  availableProjects: WorktreeTimelineProjectOption[];
  orphanProjects: WorktreeTimelineOrphanProject[];
  totalOrphanCount: number;
}

type WorkflowWorktreeInfoCompat = NonNullable<
  WorkflowRunState["worktrees"]["backend"]
> &
  WorkflowWorktreeArchiveFields;

interface BeijingDateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  dayOfWeek: number; // 0=Sun..6=Sat
}

function getBeijingDateParts(ms: number): BeijingDateParts {
  const shifted = new Date(ms + BEIJING_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(),
  };
}

function beijingMidnightMs(year: number, month1Based: number, day: number): number {
  return Date.UTC(year, month1Based - 1, day, 0, 0, 0, 0) - BEIJING_OFFSET_MS;
}

function formatYearMonth(year: number, month1Based: number): string {
  return `${String(year).padStart(4, "0")}-${String(month1Based).padStart(2, "0")}`;
}

function normalizePathKey(p: string | null | undefined): string {
  if (!p) return "";
  const trimmed = p.trim();
  if (trimmed.length <= 1) return trimmed;
  return trimmed.replace(/\/+$/u, "");
}

export function parseIsoTimestampMs(iso: string | null | undefined): number | null {
  if (typeof iso !== "string") return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isWorktreeTimeRangeEqual(
  a: WorktreeTimeRange,
  b: WorktreeTimeRange,
): boolean {
  if (typeof a === "string" && typeof b === "string") return a === b;
  if (typeof a === "object" && typeof b === "object") return a.month === b.month;
  return false;
}

export function resolveWorktreeTimeBounds(
  range: WorktreeTimeRange,
  nowMs: number,
): { startMs: number; endMs: number } | null {
  if (range === "all") return null;

  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const { year, month, day, dayOfWeek } = getBeijingDateParts(safeNow);

  if (range === "today") {
    const startMs = beijingMidnightMs(year, month, day);
    return { startMs, endMs: startMs + DAY_MS };
  }

  if (range === "week") {
    // Natural week in Beijing time: Monday 00:00 (inclusive) -> next Monday 00:00 (exclusive)
    const daysSinceMonday = (dayOfWeek + 6) % 7;
    const startMs = beijingMidnightMs(year, month, day - daysSinceMonday);
    return { startMs, endMs: startMs + 7 * DAY_MS };
  }

  if (range === "month") {
    const startMs = beijingMidnightMs(year, month, 1);
    const endMs = beijingMidnightMs(year, month + 1, 1);
    return { startMs, endMs };
  }

  if (range === "last30days") {
    // Today + previous 29 natural days = 30 natural days total
    const tomorrowMs = beijingMidnightMs(year, month, day) + DAY_MS;
    const startMs = tomorrowMs - 30 * DAY_MS;
    return { startMs, endMs: tomorrowMs };
  }

  const match = MONTH_PATTERN.exec(range.month);
  if (!match) return { startMs: 0, endMs: 0 };
  const targetYear = Number(match[1]);
  const targetMonth = Number(match[2]);
  if (targetMonth < 1 || targetMonth > 12) return { startMs: 0, endMs: 0 };
  const startMs = beijingMidnightMs(targetYear, targetMonth, 1);
  const endMs = beijingMidnightMs(targetYear, targetMonth + 1, 1);
  return { startMs, endMs };
}

export function isTimestampInWorktreeRange(
  iso: string | null | undefined,
  range: WorktreeTimeRange,
  nowMs: number,
): boolean {
  if (range === "all") return true;
  const ts = parseIsoTimestampMs(iso);
  if (ts === null) return false;
  const bounds = resolveWorktreeTimeBounds(range, nowMs);
  if (!bounds) return true;
  return ts >= bounds.startMs && ts < bounds.endMs;
}

export function formatWorktreeTimeRangeLabel(
  range: WorktreeTimeRange,
  isZh: boolean = true,
): string {
  if (typeof range === "object") {
    const match = MONTH_PATTERN.exec(range.month);
    if (match && isZh) {
      return `${match[1]} 年 ${match[2]} 月`;
    }
    return range.month;
  }
  switch (range) {
    case "today":
      return isZh ? "今天" : "Today";
    case "week":
      return isZh ? "本周" : "This Week";
    case "month":
      return isZh ? "本月" : "This Month";
    case "last30days":
      return isZh ? "近 30 天" : "Last 30 Days";
    case "all":
      return isZh ? "全部时间" : "All Time";
  }
}

export function formatBeijingTimestamp(
  iso: string | null | undefined,
  includeYear: boolean = false,
): string {
  const ts = parseIsoTimestampMs(iso);
  if (ts === null) return "--";
  const shifted = new Date(ts + BEIJING_OFFSET_MS);
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  return includeYear ? `${yyyy}-${mm}-${dd} ${hh}:${mi}` : `${mm}-${dd} ${hh}:${mi}`;
}

export function classifyWorktreeTimelineBucket(
  createdAtMs: number | null,
  nowMs: number,
): WorktreeTimelineBucketId {
  if (createdAtMs === null || !Number.isFinite(createdAtMs)) {
    return "unknown";
  }
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowParts = getBeijingDateParts(safeNow);
  const todayStart = beijingMidnightMs(nowParts.year, nowParts.month, nowParts.day);
  const tomorrowStart = todayStart + DAY_MS;
  const yesterdayStart = todayStart - DAY_MS;
  const daysSinceMonday = (nowParts.dayOfWeek + 6) % 7;
  const weekStart = todayStart - daysSinceMonday * DAY_MS;
  const monthStart = beijingMidnightMs(nowParts.year, nowParts.month, 1);

  if (createdAtMs >= todayStart && createdAtMs < tomorrowStart) {
    return "today";
  }
  if (createdAtMs >= yesterdayStart && createdAtMs < todayStart) {
    return "yesterday";
  }
  if (createdAtMs >= weekStart && createdAtMs < yesterdayStart) {
    return "earlier_this_week";
  }
  if (createdAtMs >= monthStart && createdAtMs < Math.min(weekStart, yesterdayStart)) {
    return "earlier_this_month";
  }

  const itemParts = getBeijingDateParts(createdAtMs);
  return `month:${formatYearMonth(itemParts.year, itemParts.month)}`;
}

export function formatWorktreeTimelineBucketLabel(
  bucketId: WorktreeTimelineBucketId,
  isZh: boolean = true,
): string {
  switch (bucketId) {
    case "today":
      return isZh ? "今天" : "Today";
    case "yesterday":
      return isZh ? "昨天" : "Yesterday";
    case "earlier_this_week":
      return isZh ? "本周更早" : "Earlier This Week";
    case "earlier_this_month":
      return isZh ? "本月更早" : "Earlier This Month";
    case "unknown":
      return isZh ? "时间未知" : "Unknown Time";
    default: {
      const rawMonth = bucketId.slice("month:".length);
      const match = MONTH_PATTERN.exec(rawMonth);
      if (match && isZh) {
        return `${match[1]} 年 ${match[2]} 月`;
      }
      return rawMonth;
    }
  }
}

export function resolveWorktreeArchiveBadge(
  runStatus: WorkflowRunStatus,
  archiveSummary?: WorkflowWorktreeArchiveSummary,
  isZh: boolean = true,
): WorktreeArchiveBadge {
  const hasChangedFiles =
    (archiveSummary?.changedFileCount ?? 0) > 0 ||
    (archiveSummary?.changedFilesSample?.length ?? 0) > 0;
  const zeroAheadWithChanges =
    archiveSummary?.aheadCount === 0 && hasChangedFiles;

  if (runStatus === "stopped" || runStatus === "failed") {
    let detail: string | undefined;
    if (archiveSummary?.mergedIntoMain === true) {
      detail = zeroAheadWithChanges
        ? isZh
          ? "HEAD 仍在主干，未提交改动未合入"
          : "HEAD on main; uncommitted changes not merged"
        : isZh
          ? "HEAD 已在主干历史中"
          : "HEAD is ancestor of main";
    } else if (archiveSummary?.mergedIntoMain === false) {
      detail = isZh ? "HEAD 未合入主干" : "HEAD not merged into main";
    }
    return {
      kind: "aborted_archived",
      label: isZh ? "已中止归档" : "Aborted & Archived",
      badgeClass: "border-slate-200 bg-slate-100 text-slate-600",
      ...(detail ? { detail } : {}),
    };
  }

  if (zeroAheadWithChanges) {
    const detail =
      archiveSummary?.mergedIntoMain === true
        ? isZh
          ? "HEAD 仍在主干，归档前改动未提交"
          : "HEAD on main; changes were uncommitted"
        : archiveSummary?.mergedIntoMain === false
          ? isZh
            ? "HEAD 未合入主干，归档前改动未提交"
            : "HEAD not merged; changes were uncommitted"
          : undefined;
    return {
      kind: "cleaned_archived",
      label: isZh
        ? "已清理归档 · 无新增提交"
        : "Cleaned & Archived · no new commits",
      badgeClass: "border-slate-200 bg-slate-100 text-slate-600",
      ...(detail ? { detail } : {}),
    };
  }

  if (archiveSummary?.mergedIntoMain === true) {
    return {
      kind: "merged_archived",
      label: isZh ? "已合并归档" : "Merged & Archived",
      badgeClass: "border-emerald-200 bg-emerald-50 text-emerald-700",
    };
  }

  if (runStatus === "done" && archiveSummary?.mergedIntoMain !== false) {
    return {
      kind: "done_unverified_merge",
      label: isZh
        ? "已完成归档 · 合并状态未记录"
        : "Done & Archived · merge unrecorded",
      badgeClass: "border-slate-200 bg-slate-50 text-slate-700",
    };
  }

  return {
    kind: "cleaned_archived",
    label:
      archiveSummary?.mergedIntoMain === false
        ? isZh
          ? "已清理归档 · 未合并"
          : "Cleaned & Archived · unmerged"
        : isZh
          ? "已清理归档"
          : "Cleaned & Archived",
    badgeClass: "border-slate-200 bg-slate-100 text-slate-600",
  };
}

export function isWorktreeSnapshotTrustworthy(
  projects: readonly WorktreeProjectSnapshot[],
  snapshotMeta?: WorktreeTimelineSnapshotMeta,
): boolean {
  return snapshotMeta !== undefined
    ? Boolean(snapshotMeta.loaded && !snapshotMeta.stale && !snapshotMeta.error)
    : projects.length > 0;
}

export function isWorktreeProjectCoveredBySnapshot(
  projectRoot: string | null | undefined,
  projects: readonly WorktreeProjectSnapshot[],
  snapshotMeta?: WorktreeTimelineSnapshotMeta,
): boolean {
  if (!isWorktreeSnapshotTrustworthy(projects, snapshotMeta)) return false;
  const normalizedRoot = normalizePathKey(projectRoot);
  if (!normalizedRoot) return false;
  return projects.some(
    (project) => normalizePathKey(project.projectRoot) === normalizedRoot,
  );
}

export function resolveWorktreeRoleState(params: {
  run: WorkflowRunState;
  role: WorktreeRole;
  liveItem: WorktreeItem | null;
  projectCovered: boolean;
  snapshotMeta?: WorktreeTimelineSnapshotMeta;
  isZh?: boolean;
}): WorktreeRoleProbeResolution | null {
  const { run, role, liveItem, projectCovered, snapshotMeta, isZh = true } = params;
  const rawWt = run.worktrees?.[role] as WorkflowWorktreeInfoCompat | null | undefined;
  if (!rawWt || rawWt.status === "skipped") return null;

  const cleanedAt =
    typeof rawWt.cleanedAt === "string" && rawWt.cleanedAt.trim()
      ? rawWt.cleanedAt.trim()
      : undefined;
  const archiveSummary = rawWt.archiveSummary;

  // Explicit `cleaned` status ALWAYS takes precedence over stale live snapshot items
  if (rawWt.status === "cleaned") {
    return {
      state: "archived",
      liveItem: null,
      cleanedAt,
      archiveSummary,
      archiveBadge: resolveWorktreeArchiveBadge(run.status, archiveSummary, isZh),
    };
  }

  if (liveItem) {
    return {
      state: "live",
      liveItem,
      archiveBadge: null,
    };
  }

  // Live item absent: ONLY infer externally archived when snapshot is trustworthy,
  // covers this project, and run is already in a terminal status.
  if (projectCovered && TERMINAL_RUN_STATUSES.has(run.status)) {
    return {
      state: "archived",
      liveItem: null,
      cleanedAt,
      archiveSummary,
      archiveBadge: resolveWorktreeArchiveBadge(run.status, archiveSummary, isZh),
    };
  }

  // Otherwise do NOT falsely assume archived
  return {
    state: "unknown_probe",
    liveItem: null,
    archiveBadge: null,
    probeNote: snapshotMeta?.error
      ? isZh
        ? "实时体检失败，状态未确认"
        : "Live probe failed; status unconfirmed"
      : snapshotMeta?.stale
        ? isZh
          ? "快照待刷新，实时状态未确认"
          : "Snapshot stale; status unconfirmed"
        : snapshotMeta && !snapshotMeta.loaded
          ? isZh
            ? "实时体检加载中，状态待确认"
            : "Live probe loading; status pending"
          : isZh
            ? "尚未获取该项目实时体检"
            : "Live probe not loaded for this project",
  };
}

export function reconcileWorktreeProjectsWithRuns(
  projects: readonly WorktreeProjectSnapshot[],
  runsById?: ReadonlyMap<string, WorkflowRunState>,
): WorktreeProjectSnapshot[] {
  if (!runsById || runsById.size === 0) return projects.slice();
  return projects.map((project) => {
    let changed = false;
    const items = project.items.filter((item) => {
      const run = runsById.get(item.runId);
      if (!run) return true;
      const wtStatus = run.worktrees?.[item.role]?.status;
      if (wtStatus === "cleaned" || wtStatus === "skipped") {
        changed = true;
        return false;
      }
      return true;
    });
    return changed ? { ...project, items } : project;
  });
}

export function filterWorktreeProjectsByTimeRange(
  projects: readonly WorktreeProjectSnapshot[],
  range: WorktreeTimeRange,
  nowMs: number,
  runsById?: ReadonlyMap<string, WorkflowRunState>,
): WorktreeProjectSnapshot[] {
  const reconciled = reconcileWorktreeProjectsWithRuns(projects, runsById);
  if (range === "all") return reconciled;

  const out: WorktreeProjectSnapshot[] = [];
  for (const project of reconciled) {
    const items = project.items.filter((item) => {
      const createdAt =
        item.runCreatedAt || runsById?.get(item.runId)?.createdAt || null;
      return isTimestampInWorktreeRange(createdAt, range, nowMs);
    });
    if (items.length > 0) {
      out.push({
        ...project,
        items,
      });
    }
  }
  return out;
}

export function extractAvailableWorktreeMonths(
  runs: readonly WorkflowRunState[],
  projects: readonly WorktreeProjectSnapshot[],
): string[] {
  const months = new Set<string>();
  const addIso = (iso: string | null | undefined) => {
    const ts = parseIsoTimestampMs(iso);
    if (ts === null) return;
    const parts = getBeijingDateParts(ts);
    months.add(formatYearMonth(parts.year, parts.month));
  };

  for (const run of runs) {
    const hasNonSkippedWt =
      (run.worktrees?.backend && run.worktrees.backend.status !== "skipped") ||
      (run.worktrees?.frontend && run.worktrees.frontend.status !== "skipped");
    if (!hasNonSkippedWt) continue;
    addIso(run.createdAt);
  }

  for (const project of projects) {
    for (const item of project.items) {
      addIso(item.runCreatedAt);
    }
  }

  return Array.from(months).sort((a, b) => b.localeCompare(a));
}

function getBucketSortRank(bucketId: WorktreeTimelineBucketId): number {
  switch (bucketId) {
    case "today":
      return 0;
    case "yesterday":
      return 1;
    case "earlier_this_week":
      return 2;
    case "earlier_this_month":
      return 3;
    case "unknown":
      return 999_999;
    default:
      return 10;
  }
}

export function buildWorktreeTimeline(
  runs: readonly WorkflowRunState[],
  projects: readonly WorktreeProjectSnapshot[],
  filters: WorktreeTimelineFilters,
  nowMs: number,
): WorktreeTimelineModel {
  const isZh = filters.isZh ?? true;
  const keyword = (filters.keyword || "").trim().toLowerCase();
  const projectSlugFilter = (filters.projectSlug || "").trim();

  // Index live snapshot items by runId::role and record covered project roots
  const liveByKey = new Map<
    string,
    { item: WorktreeItem; project: WorktreeProjectSnapshot }
  >();
  const coveredProjectRoots = new Set<string>();
  const orphanProjects: WorktreeTimelineOrphanProject[] = [];
  let totalOrphanCount = 0;

  for (const project of projects) {
    const normalizedRoot = normalizePathKey(project.projectRoot);
    if (normalizedRoot) coveredProjectRoots.add(normalizedRoot);
    for (const item of project.items) {
      liveByKey.set(`${item.runId}::${item.role}`, { item, project });
    }
    if (project.orphans.length > 0) {
      totalOrphanCount += project.orphans.length;
      orphanProjects.push({
        projectRoot: project.projectRoot,
        projectSlug: project.projectSlug,
        orphans: project.orphans.slice(),
      });
    }
  }

  const snapshotTrustworthy = isWorktreeSnapshotTrustworthy(
    projects,
    filters.snapshotMeta,
  );

  const runsById = new Map<string, WorkflowRunState>();
  const allEntries: WorktreeTimelineRunEntry[] = [];
  const seenRoleKeys = new Set<string>();
  const projectCounts = new Map<
    string,
    { projectSlug: string; projectRoot: string; runCount: number }
  >();

  const registerProjectOption = (slug: string, root: string) => {
    const key = slug || root;
    if (!key) return;
    const existing = projectCounts.get(key);
    if (existing) {
      existing.runCount += 1;
    } else {
      projectCounts.set(key, {
        projectSlug: slug || key,
        projectRoot: root,
        runCount: 1,
      });
    }
  };

  for (const run of runs) {
    runsById.set(run.runId, run);
    const roles: WorktreeTimelineRoleEntry[] = [];
    const roleList: WorktreeRole[] = ["backend", "frontend"];
    const rootNormalized = normalizePathKey(run.projectRoot);
    const projectCovered =
      snapshotTrustworthy &&
      Boolean(rootNormalized) &&
      coveredProjectRoots.has(rootNormalized);

    let latestCleanedAtMs = -1;
    let latestCleanedAt: string | null = null;

    for (const role of roleList) {
      const rawWt = run.worktrees?.[role] as WorkflowWorktreeInfoCompat | null | undefined;
      if (!rawWt || rawWt.status === "skipped") continue;

      const roleKey = `${run.runId}::${role}`;
      if (seenRoleKeys.has(roleKey)) continue;
      seenRoleKeys.add(roleKey);

      const liveMatch = liveByKey.get(roleKey);
      const resolved = resolveWorktreeRoleState({
        run,
        role,
        liveItem: liveMatch?.item ?? null,
        projectCovered,
        snapshotMeta: filters.snapshotMeta,
        isZh,
      });
      if (!resolved) continue;

      if (resolved.cleanedAt) {
        const cms = parseIsoTimestampMs(resolved.cleanedAt);
        if (cms !== null && cms > latestCleanedAtMs) {
          latestCleanedAtMs = cms;
          latestCleanedAt = resolved.cleanedAt;
        }
      }

      if (resolved.state === "live" && resolved.liveItem) {
        roles.push({
          key: roleKey,
          runId: run.runId,
          role,
          branch: resolved.liveItem.branch || rawWt.branch,
          path: resolved.liveItem.path || rawWt.path,
          baseCommit: resolved.liveItem.baseCommit?.shortHash || rawWt.baseCommit,
          state: "live",
          liveItem: resolved.liveItem,
          archiveBadge: null,
        });
        continue;
      }

      if (resolved.state === "archived") {
        roles.push({
          key: roleKey,
          runId: run.runId,
          role,
          branch: rawWt.branch,
          path: rawWt.path,
          baseCommit: rawWt.baseCommit,
          state: "archived",
          liveItem: null,
          cleanedAt: resolved.cleanedAt,
          archiveSummary: resolved.archiveSummary,
          archiveBadge: resolved.archiveBadge,
        });
        continue;
      }

      roles.push({
        key: roleKey,
        runId: run.runId,
        role,
        branch: rawWt.branch,
        path: rawWt.path,
        baseCommit: rawWt.baseCommit,
        state: "unknown_probe",
        liveItem: null,
        archiveBadge: null,
        probeNote: resolved.probeNote,
      });
    }

    if (roles.length === 0) continue;

    const meta = resolveWorkflowDisplayMeta(run);
    const createdAtMs = parseIsoTimestampMs(run.createdAt);
    const bucketId = classifyWorktreeTimelineBucket(createdAtMs, nowMs);
    const hasLiveRole = roles.some((r) => r.state === "live");
    const canCleanRun =
      hasLiveRole &&
      (run.status === "awaiting_final_review" ||
        run.status === "done" ||
        run.status === "stopped" ||
        run.status === "failed");

    registerProjectOption(run.projectSlug, run.projectRoot);

    allEntries.push({
      runId: run.runId,
      run,
      displayTitle: meta.displayTitle,
      proposalTitle: meta.proposalTitle,
      proposalId: meta.proposalId,
      projectRoomId: run.projectRoomId,
      projectSlug: run.projectSlug,
      projectRoot: run.projectRoot,
      runStatus: run.status,
      createdAt: run.createdAt || null,
      createdAtMs,
      updatedAt: run.updatedAt || null,
      finalizedAt: run.finalReview?.finalizedAt ?? null,
      latestCleanedAt,
      bucketId,
      roles,
      hasLiveRole,
      canCleanRun,
    });
  }

  // Fallback for live snapshot items whose runId is not present in `runs`
  const extraRunEntries = new Map<string, WorktreeTimelineRunEntry>();
  for (const project of projects) {
    for (const item of project.items) {
      if (runsById.has(item.runId)) continue;
      const roleKey = `${item.runId}::${item.role}`;
      if (seenRoleKeys.has(roleKey)) continue;
      seenRoleKeys.add(roleKey);

      const roleEntry: WorktreeTimelineRoleEntry = {
        key: roleKey,
        runId: item.runId,
        role: item.role,
        branch: item.branch,
        path: item.path,
        baseCommit: item.baseCommit?.shortHash || "",
        state: "live",
        liveItem: item,
        archiveBadge: null,
      };

      const existing = extraRunEntries.get(item.runId);
      if (existing) {
        existing.roles.push(roleEntry);
      } else {
        const createdAtMs = parseIsoTimestampMs(item.runCreatedAt);
        const bucketId = classifyWorktreeTimelineBucket(createdAtMs, nowMs);
        registerProjectOption(project.projectSlug, project.projectRoot);
        const entry: WorktreeTimelineRunEntry = {
          runId: item.runId,
          run: null,
          displayTitle: item.displayTitle || item.runId,
          proposalTitle: item.proposalTitle,
          proposalId: item.proposalId,
          projectRoomId: item.projectRoomId,
          projectSlug: project.projectSlug,
          projectRoot: project.projectRoot,
          runStatus: item.runStatus,
          createdAt: item.runCreatedAt || null,
          createdAtMs,
          updatedAt: item.runUpdatedAt || null,
          finalizedAt: item.finalizedAt ?? null,
          latestCleanedAt: null,
          bucketId,
          roles: [roleEntry],
          hasLiveRole: true,
          canCleanRun:
            item.runStatus === "awaiting_final_review" ||
            item.runStatus === "done" ||
            item.runStatus === "stopped" ||
            item.runStatus === "failed",
        };
        extraRunEntries.set(item.runId, entry);
        allEntries.push(entry);
      }
    }
  }

  const availableMonths = extractAvailableWorktreeMonths(runs, projects);
  const availableProjects = Array.from(projectCounts.values()).sort((a, b) =>
    a.projectSlug.localeCompare(b.projectSlug),
  );

  // Apply range, project, and keyword filters
  const filteredEntries = allEntries.filter((entry) => {
    if (!isTimestampInWorktreeRange(entry.createdAt, filters.range, nowMs)) {
      return false;
    }
    if (projectSlugFilter && entry.projectSlug !== projectSlugFilter) {
      return false;
    }
    if (keyword) {
      const haystacks = [
        entry.displayTitle,
        entry.proposalTitle || "",
        entry.proposalId || "",
        entry.runId,
        entry.projectSlug,
        ...entry.roles.map((r) => r.branch),
        ...entry.roles.map((r) => r.path),
      ];
      const matched = haystacks.some((h) => h.toLowerCase().includes(keyword));
      if (!matched) return false;
    }
    return true;
  });

  // Sort entries descending by createdAt (unknown timestamps last, deterministic tie-break by runId)
  filteredEntries.sort((a, b) => {
    const aMs = a.createdAtMs ?? Number.NEGATIVE_INFINITY;
    const bMs = b.createdAtMs ?? Number.NEGATIVE_INFINITY;
    if (aMs !== bMs) return bMs - aMs;
    return b.runId.localeCompare(a.runId);
  });

  // Compute stats strictly from the filtered set (never counting orphans)
  const stats: WorktreeTimelineStats = {
    totalWorktrees: 0,
    totalRuns: filteredEntries.length,
    running: 0,
    awaitingMerge: 0,
    cleanable: 0,
    attention: 0,
    archived: 0,
    unknownProbe: 0,
  };

  const bucketMap = new Map<WorktreeTimelineBucketId, WorktreeTimelineRunEntry[]>();
  for (const entry of filteredEntries) {
    const list = bucketMap.get(entry.bucketId);
    if (list) list.push(entry);
    else bucketMap.set(entry.bucketId, [entry]);

    for (const role of entry.roles) {
      stats.totalWorktrees += 1;
      if (role.state === "archived") {
        stats.archived += 1;
      } else if (role.state === "unknown_probe") {
        stats.unknownProbe += 1;
      } else if (role.liveItem) {
        switch (role.liveItem.healthState) {
          case "running":
            stats.running += 1;
            break;
          case "awaiting_merge":
            stats.awaitingMerge += 1;
            break;
          case "merged_cleanable":
            stats.cleanable += 1;
            break;
          case "stale_dirty":
          case "missing_dir":
            stats.attention += 1;
            break;
        }
      }
    }
  }

  const buckets: WorktreeTimelineBucket[] = Array.from(bucketMap.entries())
    .sort(([aId], [bId]) => {
      const rankDiff = getBucketSortRank(aId) - getBucketSortRank(bId);
      if (rankDiff !== 0) return rankDiff;
      // Both are "month:YYYY-MM" -> descending by month string
      return bId.localeCompare(aId);
    })
    .map(([id, entries]) => ({
      id,
      label: formatWorktreeTimelineBucketLabel(id, isZh),
      entries,
      runCount: entries.length,
      worktreeCount: entries.reduce((sum, e) => sum + e.roles.length, 0),
    }));

  return {
    buckets,
    entries: filteredEntries,
    stats,
    availableMonths,
    availableProjects,
    orphanProjects: projectSlugFilter
      ? orphanProjects.filter((p) => p.projectSlug === projectSlugFilter)
      : orphanProjects,
    totalOrphanCount: projectSlugFilter
      ? orphanProjects
          .filter((p) => p.projectSlug === projectSlugFilter)
          .reduce((sum, p) => sum + p.orphans.length, 0)
      : totalOrphanCount,
  };
}
