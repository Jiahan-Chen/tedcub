import assert from "node:assert/strict";
import test from "node:test";
import type {
  WorkflowRunState,
  WorkflowStageRuntimeState,
} from "@chat-sop/sop-kernel/types";
import type {
  WorkflowWorktreeArchiveFields,
  WorktreeItem,
  WorktreeOrphan,
  WorktreeProjectSnapshot,
} from "../../api";
import {
  buildWorktreeTimeline,
  classifyWorktreeTimelineBucket,
  extractAvailableWorktreeMonths,
  filterWorktreeProjectsByTimeRange,
  formatWorktreeTimeRangeLabel,
  isTimestampInWorktreeRange,
  resolveWorktreeArchiveBadge,
  resolveWorktreeTimeBounds,
} from "./worktree-timeline-model";

function bj(isoLocalWithoutTz: string): string {
  return `${isoLocalWithoutTz}+08:00`;
}

function bjMs(isoLocalWithoutTz: string): number {
  return Date.parse(bj(isoLocalWithoutTz));
}

function makeStage(
  status: WorkflowStageRuntimeState["status"] = "pending",
): WorkflowStageRuntimeState {
  return {
    status,
    activeSubRoomId: null,
    supersededSubRoomIds: [],
    attempts: [],
    latestOutputExcerpt: null,
  };
}

function makeRun(
  overrides: Partial<WorkflowRunState> & {
    runId: string;
    backendArchive?: WorkflowWorktreeArchiveFields & { status?: "active" | "cleaned" | "skipped" };
    frontendArchive?: WorkflowWorktreeArchiveFields & { status?: "active" | "cleaned" | "skipped" } | null;
  },
): WorkflowRunState {
  const { runId, backendArchive, frontendArchive, ...rest } = overrides;
  const backendWt = {
    branch: `wf/${runId}/backend`,
    path: `/home/martin/.tedcub/worktrees/${rest.projectSlug || "tedcub"}/${runId}/backend`,
    baseCommit: "f9eee62",
    status: backendArchive?.status ?? "active",
    ...(backendArchive?.cleanedAt ? { cleanedAt: backendArchive.cleanedAt } : {}),
    ...(backendArchive?.archiveSummary ? { archiveSummary: backendArchive.archiveSummary } : {}),
  };
  const frontendWt =
    frontendArchive === null
      ? null
      : {
          branch: `wf/${runId}/frontend`,
          path: `/home/martin/.tedcub/worktrees/${rest.projectSlug || "tedcub"}/${runId}/frontend`,
          baseCommit: "f9eee62",
          status: frontendArchive?.status ?? "active",
          ...(frontendArchive?.cleanedAt ? { cleanedAt: frontendArchive.cleanedAt } : {}),
          ...(frontendArchive?.archiveSummary ? { archiveSummary: frontendArchive.archiveSummary } : {}),
        };

  return {
    schemaVersion: 1,
    runId,
    revision: 1,
    projectRoomId: rest.projectRoomId ?? "room_tedcub",
    projectSlug: rest.projectSlug ?? "tedcub",
    projectRoot: rest.projectRoot ?? "/home/martin/tedcub",
    profileName: "default",
    task: rest.task ?? `任务 ${runId}`,
    proposalId: rest.proposalId,
    title: rest.title ?? `标题 ${runId}`,
    proposalTitle: rest.proposalTitle,
    options: {
      skipFrontend: frontendWt === null,
      skipBackend: false,
      useWorktree: true,
      baseRef: "main",
      maxRounds: 5,
      gateMode: "bot-auto",
    },
    status: rest.status ?? "done",
    currentStage: rest.currentStage ?? null,
    currentRound: 1,
    autoRoundsUsed: 0,
    worktrees: {
      backend: backendWt as WorkflowRunState["worktrees"]["backend"],
      frontend: frontendWt as WorkflowRunState["worktrees"]["frontend"],
    },
    stages: {
      research: makeStage("done"),
      backend: makeStage("done"),
      frontend: makeStage(frontendWt ? "done" : "skipped"),
      review: makeStage("done"),
      summary: makeStage("done"),
    },
    reviews: [],
    activeGate: null,
    gateDecisions: [],
    finalReview: {
      summarySubRoomId: null,
      summaryExcerpt: null,
      overlappingFiles: [],
      finalizedBy: null,
      finalizedAt: rest.finalReview?.finalizedAt ?? null,
    },
    createdAt: rest.createdAt ?? bj("2026-12-19T10:00:00"),
    updatedAt: rest.updatedAt ?? bj("2026-12-19T11:00:00"),
    ...rest,
    ...(rest.worktrees ? { worktrees: rest.worktrees } : {}),
  } as WorkflowRunState;
}

function makeLiveItem(overrides: Partial<WorktreeItem> & { runId: string; role: "backend" | "frontend" }): WorktreeItem {
  return {
    runId: overrides.runId,
    displayTitle: overrides.displayTitle ?? `标题 ${overrides.runId}`,
    proposalTitle: overrides.proposalTitle,
    proposalId: overrides.proposalId,
    projectRoomId: overrides.projectRoomId ?? "room_tedcub",
    runStatus: overrides.runStatus ?? "running",
    stageSubRoomId: overrides.stageSubRoomId ?? `sub_${overrides.runId}_${overrides.role}`,
    role: overrides.role,
    branch: overrides.branch ?? `wf/${overrides.runId}/${overrides.role}`,
    path: overrides.path ?? `/home/martin/.tedcub/worktrees/tedcub/${overrides.runId}/${overrides.role}`,
    exists: overrides.exists ?? true,
    registeredInGit: overrides.registeredInGit ?? true,
    baseCommit: overrides.baseCommit ?? {
      hash: "f9eee62000000000000000000000000000000000",
      shortHash: "f9eee62",
      subject: "feat: base",
      committedAt: bj("2026-12-18T08:00:00"),
    },
    headCommit: overrides.headCommit ?? {
      hash: "aaa1111000000000000000000000000000000000",
      shortHash: "aaa1111",
      subject: "feat: head",
      committedAt: bj("2026-12-19T10:30:00"),
    },
    aheadCount: overrides.aheadCount ?? 2,
    behindMainCount: overrides.behindMainCount ?? 0,
    dirtyCount: overrides.dirtyCount ?? 0,
    changedFiles: overrides.changedFiles ?? [],
    overlappingFiles: overrides.overlappingFiles ?? [],
    healthState: overrides.healthState ?? "running",
    runCreatedAt: overrides.runCreatedAt ?? bj("2026-12-19T10:00:00"),
    runUpdatedAt: overrides.runUpdatedAt ?? bj("2026-12-19T11:00:00"),
    finalizedAt: overrides.finalizedAt ?? null,
  };
}

function makeProjectSnapshot(
  items: WorktreeItem[],
  overrides?: Partial<WorktreeProjectSnapshot>,
): WorktreeProjectSnapshot {
  return {
    projectRoot: overrides?.projectRoot ?? "/home/martin/tedcub",
    projectSlug: overrides?.projectSlug ?? "tedcub",
    mainRepo: overrides?.mainRepo ?? {
      branch: "main",
      headCommit: {
        hash: "f9eee62000000000000000000000000000000000",
        shortHash: "f9eee62",
        subject: "feat: main",
        committedAt: bj("2026-12-19T08:00:00"),
      },
      mainDirtyCount: 0,
    },
    trunkCommits: overrides?.trunkCommits ?? [],
    items,
    orphans: overrides?.orphans ?? [],
    warnings: overrides?.warnings ?? [],
  };
}

test("resolveWorktreeTimeBounds & isTimestampInWorktreeRange handle week crossing (Sun->Mon), month crossing, year crossing, leap day, and last 30 days", () => {
  // 1. Sunday 2026-12-20 23:59:59 vs Monday 2026-12-21 00:00:00 (Beijing natural week)
  const sundayNow = bjMs("2026-12-20T18:00:00");
  const sunWeekBounds = resolveWorktreeTimeBounds("week", sundayNow)!;
  assert.equal(sunWeekBounds.startMs, bjMs("2026-12-14T00:00:00"));
  assert.equal(sunWeekBounds.endMs, bjMs("2026-12-21T00:00:00"));
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-13T23:59:59.999"), "week", sundayNow), false);
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-14T00:00:00.000"), "week", sundayNow), true);
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-20T23:59:59.999"), "week", sundayNow), true);
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-21T00:00:00.000"), "week", sundayNow), false);

  const mondayNow = bjMs("2026-12-21T00:00:00");
  const monWeekBounds = resolveWorktreeTimeBounds("week", mondayNow)!;
  assert.equal(monWeekBounds.startMs, bjMs("2026-12-21T00:00:00"));
  assert.equal(monWeekBounds.endMs, bjMs("2026-12-28T00:00:00"));
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-20T23:59:59.999"), "week", mondayNow), false);
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-21T00:00:00.000"), "week", mondayNow), true);

  // 2. Month crossing & year crossing (2026-12 -> 2027-01)
  const dec31Now = bjMs("2026-12-31T22:00:00");
  const decBounds = resolveWorktreeTimeBounds("month", dec31Now)!;
  assert.equal(decBounds.startMs, bjMs("2026-12-01T00:00:00"));
  assert.equal(decBounds.endMs, bjMs("2027-01-01T00:00:00"));
  assert.equal(isTimestampInWorktreeRange(bj("2026-11-30T23:59:59.999"), "month", dec31Now), false);
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-01T00:00:00.000"), "month", dec31Now), true);
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-31T23:59:59.999"), "month", dec31Now), true);
  assert.equal(isTimestampInWorktreeRange(bj("2027-01-01T00:00:00.000"), "month", dec31Now), false);

  // Specific month YYYY-MM across leap day (2024-02 has 29 days)
  const leapFeb = resolveWorktreeTimeBounds({ month: "2024-02" }, dec31Now)!;
  assert.equal(leapFeb.startMs, bjMs("2024-02-01T00:00:00"));
  assert.equal(leapFeb.endMs, bjMs("2024-03-01T00:00:00"));
  assert.equal(isTimestampInWorktreeRange(bj("2024-02-29T23:59:59.999"), { month: "2024-02" }, dec31Now), true);
  assert.equal(isTimestampInWorktreeRange(bj("2024-03-01T00:00:00.000"), { month: "2024-02" }, dec31Now), false);

  // Non-leap year Feb 2026 has 28 days
  const nonLeapFeb = resolveWorktreeTimeBounds({ month: "2026-02" }, dec31Now)!;
  assert.equal(nonLeapFeb.endMs, bjMs("2026-03-01T00:00:00"));
  assert.equal((nonLeapFeb.endMs - nonLeapFeb.startMs) / (24 * 60 * 60 * 1000), 28);

  // Invalid YYYY-MM returns empty range
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-19T12:00:00"), { month: "2026-13" }, dec31Now), false);

  // 3. Last 30 days: today (2026-12-19) + previous 29 natural days = [2026-11-20 00:00, 2026-12-20 00:00)
  const now19 = bjMs("2026-12-19T12:30:00");
  const last30 = resolveWorktreeTimeBounds("last30days", now19)!;
  assert.equal(last30.startMs, bjMs("2026-11-20T00:00:00"));
  assert.equal(last30.endMs, bjMs("2026-12-20T00:00:00"));
  assert.equal(isTimestampInWorktreeRange(bj("2026-11-19T23:59:59.999"), "last30days", now19), false);
  assert.equal(isTimestampInWorktreeRange(bj("2026-11-20T00:00:00.000"), "last30days", now19), true);
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-19T23:59:59.999"), "last30days", now19), true);
  assert.equal(isTimestampInWorktreeRange(bj("2026-12-20T00:00:00.000"), "last30days", now19), false);

  // Invalid timestamps excluded from bounded ranges, included in "all"
  assert.equal(isTimestampInWorktreeRange("not-a-date", "today", now19), false);
  assert.equal(isTimestampInWorktreeRange("not-a-date", "all", now19), true);
  assert.equal(formatWorktreeTimeRangeLabel({ month: "2026-12" }, true), "2026 年 12 月");
  assert.equal(formatWorktreeTimeRangeLabel("week", true), "本周");
});

test("buildWorktreeTimeline anchors exclusively on createdAt (updatedAt crossing week does not drift), deduplicates roles, and separates archive badges", () => {
  // Now: Saturday 2026-12-19 12:30 Beijing (week starts Mon 2026-12-14 00:00)
  const nowMs = bjMs("2026-12-19T12:30:00");

  // Run 1: Created last week (Sun 2026-12-13), updated THIS week (Fri 2026-12-18) -> MUST NOT enter "week"
  const lastWeekRun = makeRun({
    runId: "wf_last_week",
    title: "上周创建本周更新",
    createdAt: bj("2026-12-13T20:00:00"),
    updatedAt: bj("2026-12-18T10:00:00"),
    status: "done",
    backendArchive: {
      status: "cleaned",
      cleanedAt: bj("2026-12-18T10:00:00"),
      archiveSummary: { mergedIntoMain: true, aheadCount: 3, changedFileCount: 5 },
    },
    frontendArchive: null,
  });

  // Run 2: Created today (2026-12-19), backend is live, frontend is explicitly cleaned (even if stale snapshot still mentions frontend!)
  const todayRun = makeRun({
    runId: "wf_today_mixed",
    title: "今日活跃加已清理混合",
    proposalId: "20261219-1157",
    proposalTitle: "Worktree 时间线升级",
    createdAt: bj("2026-12-19T09:00:00"),
    updatedAt: bj("2026-12-19T12:00:00"),
    status: "running",
    backendArchive: { status: "active" },
    frontendArchive: {
      status: "cleaned",
      cleanedAt: bj("2026-12-19T11:30:00"),
      archiveSummary: { mergedIntoMain: false, changedFileCount: 2 },
    },
  });

  // Run 3: Created yesterday (2026-12-18), stopped & archived without snapshot
  const yesterdayAborted = makeRun({
    runId: "wf_yesterday_aborted",
    title: "昨日中止归档",
    projectSlug: "enzymeagent",
    projectRoot: "/home/martin/AI/EnzymeAgent",
    createdAt: bj("2026-12-18T15:00:00"),
    updatedAt: bj("2026-12-18T16:00:00"),
    status: "stopped",
    backendArchive: { status: "cleaned" },
    frontendArchive: { status: "skipped" },
  });

  // Run 4: Created earlier this week (Tue 2026-12-15), done & cleaned with no merge evidence
  const earlierWeekDone = makeRun({
    runId: "wf_earlier_week_done",
    title: "本周更早完成未记录合并",
    createdAt: bj("2026-12-15T14:00:00"),
    updatedAt: bj("2026-12-15T18:00:00"),
    status: "done",
    backendArchive: { status: "cleaned" },
    frontendArchive: null,
  });

  // Run 5: Invalid createdAt -> appears only in "all" under "unknown" bucket
  const unknownTimeRun = makeRun({
    runId: "wf_unknown_time",
    title: "损坏时间记录",
    createdAt: "invalid-iso",
    updatedAt: "invalid-iso",
    status: "done",
    backendArchive: { status: "cleaned" },
    frontendArchive: null,
  });

  // Live snapshot includes stale frontend item for todayRun (which is explicitly cleaned in run.yaml) + orphan
  const projects: WorktreeProjectSnapshot[] = [
    makeProjectSnapshot(
      [
        makeLiveItem({
          runId: "wf_today_mixed",
          role: "backend",
          healthState: "running",
          runCreatedAt: bj("2026-12-19T09:00:00"),
          runUpdatedAt: bj("2026-12-19T12:00:00"),
        }),
        makeLiveItem({
          runId: "wf_today_mixed",
          role: "frontend",
          healthState: "missing_dir", // Stale snapshot warning that MUST be overridden by explicit cleaned status
          runCreatedAt: bj("2026-12-19T09:00:00"),
          runUpdatedAt: bj("2026-12-19T12:00:00"),
        }),
      ],
      {
        orphans: [
          {
            kind: "empty_residual_dir",
            path: "/home/martin/.tedcub/worktrees/tedcub/wf_empty_dir",
            branch: null,
          },
        ],
      },
    ),
  ];

  // Filter by "week"
  const weekModel = buildWorktreeTimeline(
    [lastWeekRun, todayRun, yesterdayAborted, earlierWeekDone, unknownTimeRun],
    projects,
    { range: "week", snapshotMeta: { loaded: true, stale: false, error: null }, isZh: true },
    nowMs,
  );

  // lastWeekRun (created Sun Dec 13, updated Fri Dec 18) & unknownTimeRun MUST be excluded from "week"
  assert.deepEqual(
    weekModel.entries.map((e) => e.runId),
    ["wf_today_mixed", "wf_yesterday_aborted", "wf_earlier_week_done"],
  );
  assert.deepEqual(
    weekModel.buckets.map((b) => b.id),
    ["today", "yesterday", "earlier_this_week"],
  );

  // Explicit cleaned frontend in todayRun MUST take precedence over stale snapshot missing_dir
  const todayEntry = weekModel.entries[0];
  assert.equal(todayEntry.roles.length, 2);
  const feRole = todayEntry.roles.find((r) => r.role === "frontend")!;
  assert.equal(feRole.state, "archived");
  assert.equal(feRole.liveItem, null);
  assert.equal(feRole.archiveBadge?.kind, "cleaned_archived");

  // Skipped frontend in yesterdayAborted MUST NOT be listed
  const yesterdayEntry = weekModel.entries[1];
  assert.equal(yesterdayEntry.roles.length, 1);
  assert.equal(yesterdayEntry.roles[0].archiveBadge?.kind, "aborted_archived");

  // Done without mergedIntoMain -> done_unverified_merge
  const earlierEntry = weekModel.entries[2];
  assert.equal(earlierEntry.roles[0].archiveBadge?.kind, "done_unverified_merge");

  // Stats strictly reflect filtered roles (4 roles across 3 runs) and NEVER count orphans
  assert.deepEqual(weekModel.stats, {
    totalWorktrees: 4,
    totalRuns: 3,
    running: 1,
    awaitingMerge: 0,
    cleanable: 0,
    attention: 0,
    archived: 3,
    unknownProbe: 0,
  });
  assert.equal(weekModel.totalOrphanCount, 1);

  // All-time model includes lastWeekRun (merged_archived) and unknownTimeRun (unknown bucket last)
  const allModel = buildWorktreeTimeline(
    [lastWeekRun, todayRun, yesterdayAborted, earlierWeekDone, unknownTimeRun],
    projects,
    { range: "all", snapshotMeta: { loaded: true, stale: false, error: null }, isZh: true },
    nowMs,
  );
  assert.equal(allModel.entries.length, 5);
  assert.equal(allModel.buckets[allModel.buckets.length - 1].id, "unknown");
  const lastWeekEntry = allModel.entries.find((e) => e.runId === "wf_last_week")!;
  assert.equal(lastWeekEntry.roles[0].archiveBadge?.kind, "merged_archived");

  // Project and keyword filters
  const kwModel = buildWorktreeTimeline(
    [lastWeekRun, todayRun, yesterdayAborted, earlierWeekDone],
    projects,
    { range: "all", keyword: "20261219-1157", isZh: true },
    nowMs,
  );
  assert.deepEqual(kwModel.entries.map((e) => e.runId), ["wf_today_mixed"]);

  const projModel = buildWorktreeTimeline(
    [lastWeekRun, todayRun, yesterdayAborted, earlierWeekDone],
    projects,
    { range: "all", projectSlug: "enzymeagent", isZh: true },
    nowMs,
  );
  assert.deepEqual(projModel.entries.map((e) => e.runId), ["wf_yesterday_aborted"]);
  assert.equal(projModel.totalOrphanCount, 0);
});

test("buildWorktreeTimeline does NOT misclassify active terminal run as archived when snapshot is failed, stale, or project uncovered", () => {
  const nowMs = bjMs("2026-12-19T12:30:00");
  const terminalActiveRun = makeRun({
    runId: "wf_terminal_still_active",
    status: "done",
    createdAt: bj("2026-12-19T08:00:00"),
    backendArchive: { status: "active" },
    frontendArchive: null,
  });

  // 1. Snapshot probe failed
  const failedModel = buildWorktreeTimeline(
    [terminalActiveRun],
    [],
    { range: "all", snapshotMeta: { loaded: true, stale: false, error: "GIT_TIMEOUT" } },
    nowMs,
  );
  assert.equal(failedModel.entries[0].roles[0].state, "unknown_probe");
  assert.equal(failedModel.stats.unknownProbe, 1);
  assert.equal(failedModel.stats.archived, 0);

  // 2. Snapshot stale
  const staleModel = buildWorktreeTimeline(
    [terminalActiveRun],
    [makeProjectSnapshot([])],
    { range: "all", snapshotMeta: { loaded: true, stale: true, error: null } },
    nowMs,
  );
  assert.equal(staleModel.entries[0].roles[0].state, "unknown_probe");

  // 3. Snapshot trustworthy & covers project root -> terminal run absent from live items is inferred archived
  const coveredModel = buildWorktreeTimeline(
    [terminalActiveRun],
    [makeProjectSnapshot([])],
    { range: "all", snapshotMeta: { loaded: true, stale: false, error: null } },
    nowMs,
  );
  assert.equal(coveredModel.entries[0].roles[0].state, "archived");
  assert.equal(coveredModel.stats.archived, 1);
});

test("classifyWorktreeTimelineBucket, filterWorktreeProjectsByTimeRange, extractAvailableWorktreeMonths, and resolveWorktreeArchiveBadge", () => {
  const nowMs = bjMs("2026-12-19T15:00:00"); // Saturday
  assert.equal(classifyWorktreeTimelineBucket(bjMs("2026-12-19T00:00:00"), nowMs), "today");
  assert.equal(classifyWorktreeTimelineBucket(bjMs("2026-12-18T23:59:59"), nowMs), "yesterday");
  assert.equal(classifyWorktreeTimelineBucket(bjMs("2026-12-14T08:00:00"), nowMs), "earlier_this_week");
  assert.equal(classifyWorktreeTimelineBucket(bjMs("2026-12-05T08:00:00"), nowMs), "earlier_this_month");
  assert.equal(classifyWorktreeTimelineBucket(bjMs("2026-11-30T23:59:59"), nowMs), "month:2026-11");
  assert.equal(classifyWorktreeTimelineBucket(null, nowMs), "unknown");

  const projects = [
    makeProjectSnapshot([
      makeLiveItem({
        runId: "wf_dec",
        role: "backend",
        runCreatedAt: bj("2026-12-19T09:00:00"),
      }),
      makeLiveItem({
        runId: "wf_nov",
        role: "frontend",
        runCreatedAt: bj("2026-11-10T09:00:00"),
      }),
    ]),
  ];

  const todayProjects = filterWorktreeProjectsByTimeRange(projects, "today", nowMs);
  assert.equal(todayProjects.length, 1);
  assert.deepEqual(todayProjects[0].items.map((i) => i.runId), ["wf_dec"]);

  const months = extractAvailableWorktreeMonths([], projects);
  assert.deepEqual(months, ["2026-12", "2026-11"]);

  assert.equal(resolveWorktreeArchiveBadge("done", { mergedIntoMain: true }).kind, "merged_archived");
  assert.equal(resolveWorktreeArchiveBadge("failed").kind, "aborted_archived");
  assert.equal(resolveWorktreeArchiveBadge("done").kind, "done_unverified_merge");
  assert.equal(resolveWorktreeArchiveBadge("awaiting_final_review").kind, "cleaned_archived");
});

test("rework P1 #2: filterWorktreeProjectsByTimeRange strips cleaned/skipped roles across all & month ranges while preserving orphans and unassociated runs", () => {
  const nowMs = bjMs("2026-12-19T15:00:00");
  const doneRun = makeRun({
    runId: "wf_done_cleaned",
    status: "done",
    createdAt: bj("2026-12-19T09:00:00"),
    backendArchive: { status: "cleaned" },
    frontendArchive: { status: "skipped" },
  });
  const runsById = new Map<string, WorkflowRunState>([[doneRun.runId, doneRun]]);

  const orphan: WorktreeOrphan = {
    kind: "empty_residual_dir",
    path: "/home/martin/.tedcub/worktrees/tedcub/wf_empty_shell",
    branch: null,
  };

  const staleProjects = [
    makeProjectSnapshot(
      [
        makeLiveItem({
          runId: "wf_done_cleaned",
          role: "backend",
          runStatus: "done",
          healthState: "missing_dir",
          exists: false,
          runCreatedAt: bj("2026-12-19T09:00:00"),
        }),
        makeLiveItem({
          runId: "wf_done_cleaned",
          role: "frontend",
          runStatus: "done",
          healthState: "stale_dirty",
          runCreatedAt: bj("2026-12-19T09:00:00"),
        }),
        makeLiveItem({
          runId: "wf_unassociated",
          role: "backend",
          runStatus: "running",
          healthState: "running",
          runCreatedAt: bj("2026-12-19T10:00:00"),
        }),
      ],
      { orphans: [orphan] },
    ),
  ];

  // All-time range must strip cleaned & skipped roles while keeping unassociated runs and orphans
  const allFiltered = filterWorktreeProjectsByTimeRange(staleProjects, "all", nowMs, runsById);
  assert.equal(allFiltered.length, 1);
  assert.deepEqual(
    allFiltered[0].items.map((i) => `${i.runId}::${i.role}`),
    ["wf_unassociated::backend"],
  );
  assert.equal(allFiltered[0].orphans.length, 1);

  // Specific month range must also strip cleaned & skipped roles
  const decFiltered = filterWorktreeProjectsByTimeRange(
    staleProjects,
    { month: "2026-12" },
    nowMs,
    runsById,
  );
  assert.equal(decFiltered.length, 1);
  assert.deepEqual(
    decFiltered[0].items.map((i) => `${i.runId}::${i.role}`),
    ["wf_unassociated::backend"],
  );

  // Project with ONLY cleaned item + orphan keeps orphan under all-time and has 0 items under month range
  const onlyCleanedProjects = [
    makeProjectSnapshot([staleProjects[0].items[0]], { orphans: [orphan] }),
  ];
  const onlyCleanedAll = filterWorktreeProjectsByTimeRange(
    onlyCleanedProjects,
    "all",
    nowMs,
    runsById,
  );
  assert.equal(onlyCleanedAll.length, 1);
  assert.equal(onlyCleanedAll[0].items.length, 0);
  assert.equal(onlyCleanedAll[0].orphans.length, 1);

  const onlyCleanedDec = filterWorktreeProjectsByTimeRange(
    onlyCleanedProjects,
    { month: "2026-12" },
    nowMs,
    runsById,
  );
  assert.equal(onlyCleanedDec.length, 0);
});

test("rework r2 P2 #1: stopped/failed take precedence over mergedIntoMain and zero-ahead uncommitted changes never claim merged", () => {
  const zeroAheadUncommitted = {
    headCommit: {
      hash: "204e1a7000000000000000000000000000000000",
      shortHash: "204e1a7",
      subject: "base commit",
      committedAt: "2026-12-19T00:00:00.000Z",
    },
    aheadCount: 0,
    changedFileCount: 35,
    changedFilesSample: ["packages/web-chat/src/a.ts"],
    mergedIntoMain: true,
  };

  // Stopped & failed MUST show aborted_archived even when HEAD is ancestor of main
  for (const status of ["stopped", "failed"] as const) {
    const badgeZh = resolveWorktreeArchiveBadge(status, zeroAheadUncommitted, true);
    assert.equal(badgeZh.kind, "aborted_archived");
    assert.equal(badgeZh.label, "已中止归档");
    assert.equal(badgeZh.detail, "HEAD 仍在主干，未提交改动未合入");

    const badgeEn = resolveWorktreeArchiveBadge(status, zeroAheadUncommitted, false);
    assert.equal(badgeEn.kind, "aborted_archived");
    assert.equal(badgeEn.label, "Aborted & Archived");
    assert.equal(badgeEn.detail, "HEAD on main; uncommitted changes not merged");

    const abortedWithCommits = resolveWorktreeArchiveBadge(
      status,
      { aheadCount: 2, changedFileCount: 3, mergedIntoMain: true },
      true,
    );
    assert.equal(abortedWithCommits.kind, "aborted_archived");
    assert.equal(abortedWithCommits.label, "已中止归档");
    assert.equal(abortedWithCommits.detail, "HEAD 已在主干历史中");

    const abortedUnmerged = resolveWorktreeArchiveBadge(
      status,
      { aheadCount: 1, changedFileCount: 1, mergedIntoMain: false },
      true,
    );
    assert.equal(abortedUnmerged.kind, "aborted_archived");
    assert.equal(abortedUnmerged.detail, "HEAD 未合入主干");
  }

  // Done or active status with aheadCount=0 & changed files MUST NOT claim merged_archived
  for (const status of ["done", "running"] as const) {
    const badge = resolveWorktreeArchiveBadge(status, zeroAheadUncommitted, true);
    assert.equal(badge.kind, "cleaned_archived");
    assert.equal(badge.label, "已清理归档 · 无新增提交");
    assert.equal(badge.detail, "HEAD 仍在主干，归档前改动未提交");
  }

  // Sample-only changed files with aheadCount=0 also avoids implying merged
  const sampleOnly = resolveWorktreeArchiveBadge(
    "done",
    { aheadCount: 0, changedFilesSample: ["dirty.ts"], mergedIntoMain: true },
    true,
  );
  assert.equal(sampleOnly.kind, "cleaned_archived");
  assert.equal(sampleOnly.label, "已清理归档 · 无新增提交");

  // Legitimately merged done run with aheadCount > 0 still yields merged_archived
  const trueMerged = resolveWorktreeArchiveBadge(
    "done",
    { aheadCount: 3, changedFileCount: 5, mergedIntoMain: true },
    true,
  );
  assert.equal(trueMerged.kind, "merged_archived");
  assert.equal(trueMerged.label, "已合并归档");
  assert.equal(trueMerged.detail, undefined);
});
