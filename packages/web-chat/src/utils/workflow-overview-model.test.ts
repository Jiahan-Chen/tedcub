import assert from "node:assert/strict";
import test from "node:test";
import type {
  WorkflowGateState,
  WorkflowRunState,
  WorkflowStageRuntimeState,
} from "@chat-sop/sop-kernel/types";
import {
  DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS,
  DEFAULT_MAX_TOTAL_REPAIR_ROUNDS,
  WORKFLOW_MERGE_RETRY_IDLE_MS,
  buildRoomsByIdMap,
  canRetryWorkflowMerge,
  classifyWorkflowTimeBucket,
  computeWorkflowOverviewCounts,
  computeWorkflowRailIndicator,
  deriveClientWorkflowShortTitle,
  deriveLegacyDeliveryStatus,
  describeWorkflowCurrentStageAndRound,
  filterWorkflowRuns,
  formatConvergenceFuseProgress,
  formatConvergenceFuseReason,
  formatWorkflowDisplayLabel,
  getExplicitWorkflowDelivery,
  getLatestReviewP2Findings,
  getWorkflowBotSignoff,
  getWorkflowConvergenceFuseInfo,
  getWorkflowMergeIdleElapsedMs,
  groupWorkflowRunsByProject,
  groupWorkflowRunsByTime,
  isWorkflowDeliveryBlocked,
  isWorkflowDeliveryMerging,
  isWorkflowDeliveryUnmerged,
  isWorkflowNeedsHuman,
  isWorkflowRunningOrAutoGate,
  matchesWorkflowStatusFilter,
  mergeWorkflowDeliveryEventByRevision,
  mergeWorkflowRunByRevision,
  mergeWorkflowRunsSnapshotByRevision,
  mergeWorkflowStageLivePatch,
  resolveWorkflowDeliveryState,
  resolveWorkflowDisplayMeta,
  resolveWorkflowProjectMeta,
  truncateUnicode,
  type WorkflowDeliveryState,
} from "./workflow-overview-model";
import {
  loadPersistedWorkspaceState,
  savePersistedWorkspaceState,
  type PersistedWorkspaceState,
} from "../workspace-state";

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

function makeGate(overrides: Partial<WorkflowGateState> & { gateId: string }): WorkflowGateState {
  return {
    round: 1,
    reason: "Gate opened",
    humanOnly: true,
    recommendedChoice: "fix-all",
    allowedChoices: ["fix-all", "stop"],
    summary: "Summary",
    blockingCount: 1,
    noteCount: 0,
    openedAt: "2026-12-17T08:00:00.000Z",
    ...overrides,
  };
}

function makeRun(
  overrides: Partial<WorkflowRunState> & { runId: string; projectRoomId: string },
): WorkflowRunState {
  const base: WorkflowRunState = {
    schemaVersion: 1,
    runId: overrides.runId,
    revision: 1,
    projectRoomId: overrides.projectRoomId,
    projectSlug: overrides.projectSlug ?? "demo-proj",
    projectRoot: "/tmp/demo-proj",
    profileName: "default",
    task: "Implement feature",
    options: {
      skipFrontend: false,
      skipBackend: false,
      useWorktree: true,
      baseRef: "main",
      maxRounds: 5,
      gateMode: "bot-auto",
    },
    status: "running",
    currentStage: "dev",
    currentRound: 1,
    autoRoundsUsed: 0,
    worktrees: { backend: null, frontend: null },
    stages: {
      research: makeStage("done"),
      backend: makeStage("running"),
      frontend: makeStage("running"),
      review: makeStage("pending"),
      summary: makeStage("pending"),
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
    createdAt: "2026-12-17T08:00:00.000Z",
    updatedAt: "2026-12-17T08:00:00.000Z",
  };
  return {
    ...base,
    ...overrides,
    options: {
      ...base.options,
      ...(overrides.options ?? {}),
    },
    stages: {
      ...base.stages,
      ...(overrides.stages ?? {}),
    },
  };
}

test("computeWorkflowRailIndicator prioritizes rose dot (needs_human) over sky dot (running)", () => {
  const humanGate = makeRun({
    runId: "wf_1",
    projectRoomId: "room_a",
    status: "waiting_gate",
    activeGate: makeGate({
      gateId: "gate_1",
      reason: "P0 found",
      humanOnly: true,
      allowedChoices: ["fix-all", "stop"],
    }),
  });
  const finalReview = makeRun({
    runId: "wf_2",
    projectRoomId: "room_a",
    status: "awaiting_final_review",
  });
  const running = makeRun({
    runId: "wf_3",
    projectRoomId: "room_b",
    status: "running",
  });
  const autoGate = makeRun({
    runId: "wf_4",
    projectRoomId: "room_b",
    status: "waiting_gate",
    activeGate: makeGate({
      gateId: "gate_2",
      reason: "bot auto",
      humanOnly: false,
      allowedChoices: ["fix-all"],
    }),
  });
  const paused = makeRun({
    runId: "wf_5",
    projectRoomId: "room_c",
    status: "paused",
  });
  const done = makeRun({
    runId: "wf_6",
    projectRoomId: "room_c",
    status: "done",
  });

  // Both needs_human and running -> needs_human wins
  const both = computeWorkflowRailIndicator([running, autoGate, humanGate, finalReview, paused, done]);
  assert.deepEqual(both, { tone: "needs_human", needsHumanCount: 2, runningCount: 2 });

  // Only running / auto-gate -> running (sky dot)
  const onlyRunning = computeWorkflowRailIndicator([running, autoGate, paused, done]);
  assert.deepEqual(onlyRunning, { tone: "running", needsHumanCount: 0, runningCount: 2 });

  // Only non-human waiting_gate -> still sky dot
  const onlyAutoGate = computeWorkflowRailIndicator([autoGate]);
  assert.deepEqual(onlyAutoGate, { tone: "running", needsHumanCount: 0, runningCount: 1 });

  // Only paused/done/stopped/failed -> null
  const terminalOnly = computeWorkflowRailIndicator([
    paused,
    done,
    makeRun({ runId: "wf_7", projectRoomId: "room_c", status: "stopped" }),
    makeRun({ runId: "wf_8", projectRoomId: "room_c", status: "failed" }),
  ]);
  assert.deepEqual(terminalOnly, { tone: null, needsHumanCount: 0, runningCount: 0 });
});

test("groupWorkflowRunsByProject sorts groups and inner runs by priority and handles orphan project rooms", () => {
  const roomsById = buildRoomsByIdMap([
    { id: "room_done", name: "Finished Project" },
    { id: "room_running", name: "Active Project" },
    { id: "room_human", name: "Needs Human Project" },
    { id: "room_paused", name: "Paused Project" },
  ]);

  const runs: WorkflowRunState[] = [
    makeRun({
      runId: "wf_done_new",
      projectRoomId: "room_done",
      projectSlug: "finished",
      status: "done",
      updatedAt: "2026-12-17T12:00:00.000Z",
    }),
    makeRun({
      runId: "wf_paused_1",
      projectRoomId: "room_paused",
      projectSlug: "paused-proj",
      status: "paused",
      updatedAt: "2026-12-17T11:00:00.000Z",
    }),
    makeRun({
      runId: "wf_running_1",
      projectRoomId: "room_running",
      projectSlug: "active-proj",
      status: "running",
      updatedAt: "2026-12-17T09:00:00.000Z",
    }),
    makeRun({
      runId: "wf_human_old_done",
      projectRoomId: "room_human",
      projectSlug: "human-proj",
      status: "done",
      updatedAt: "2026-12-17T13:00:00.000Z",
    }),
    makeRun({
      runId: "wf_human_review",
      projectRoomId: "room_human",
      projectSlug: "human-proj",
      status: "awaiting_final_review",
      updatedAt: "2026-12-17T07:00:00.000Z",
    }),
    makeRun({
      runId: "wf_human_gate",
      projectRoomId: "room_human",
      projectSlug: "human-proj",
      status: "waiting_gate",
      activeGate: makeGate({
        gateId: "g1",
        reason: "needs review",
        humanOnly: true,
        allowedChoices: ["summarize"],
        openedAt: "2026-12-17T06:00:00.000Z",
      }),
      updatedAt: "2026-12-17T06:00:00.000Z",
    }),
    makeRun({
      runId: "wf_orphan_slug",
      projectRoomId: "room_deleted_1",
      projectSlug: "legacy-repo",
      status: "stopped",
      updatedAt: "2026-12-17T12:30:00.000Z",
    }),
    makeRun({
      runId: "wf_orphan_id",
      projectRoomId: "room_deleted_2",
      projectSlug: "",
      status: "failed",
      updatedAt: "2026-12-16T10:00:00.000Z",
    }),
  ];

  const groups = groupWorkflowRunsByProject(runs, roomsById);
  assert.deepEqual(
    groups.map((g) => g.projectRoomId),
    ["room_human", "room_running", "room_paused", "room_deleted_1", "room_done", "room_deleted_2"],
  );

  // Inner run ordering in room_human: human waiting_gate (0) -> awaiting_final_review (1) -> done (5)
  assert.deepEqual(
    groups[0].runs.map((r) => r.runId),
    ["wf_human_gate", "wf_human_review", "wf_human_old_done"],
  );
  assert.equal(groups[0].needsHumanCount, 2);
  assert.equal(groups[0].archived, false);

  // Orphan fallback checks
  const orphanWithSlug = groups.find((g) => g.projectRoomId === "room_deleted_1")!;
  assert.equal(orphanWithSlug.archived, true);
  assert.equal(orphanWithSlug.projectName, "legacy-repo");

  const orphanWithId = groups.find((g) => g.projectRoomId === "room_deleted_2")!;
  assert.equal(orphanWithId.archived, true);
  assert.equal(orphanWithId.projectName, "room_deleted_2");

  const resolvedDirect = resolveWorkflowProjectMeta(runs[0], roomsById);
  assert.equal(resolvedDirect.archived, false);
  assert.equal(resolvedDirect.projectName, "Finished Project");
});

test("classifyWorkflowTimeBucket and groupWorkflowRunsByTime respect local calendar boundaries and hide empty buckets", () => {
  // Local time anchor: 2026-12-17 15:00:00 local
  const now = new Date(2026, 11, 17, 15, 0, 0).getTime();
  const todayStart = new Date(2026, 11, 17, 0, 0, 0).toISOString();
  const yesterdayLate = new Date(2026, 11, 16, 23, 59, 59).toISOString();
  const yesterdayStart = new Date(2026, 11, 16, 0, 0, 0).toISOString();
  const twoDaysAgo = new Date(2026, 11, 15, 18, 0, 0).toISOString();
  const sixDaysAgoStart = new Date(2026, 11, 11, 0, 0, 0).toISOString();
  const sevenDaysAgoLate = new Date(2026, 11, 10, 23, 59, 59).toISOString();

  assert.equal(classifyWorkflowTimeBucket(todayStart, now), "today");
  assert.equal(classifyWorkflowTimeBucket(yesterdayLate, now), "yesterday");
  assert.equal(classifyWorkflowTimeBucket(yesterdayStart, now), "yesterday");
  assert.equal(classifyWorkflowTimeBucket(twoDaysAgo, now), "last7days");
  assert.equal(classifyWorkflowTimeBucket(sixDaysAgoStart, now), "last7days");
  assert.equal(classifyWorkflowTimeBucket(sevenDaysAgoLate, now), "older");
  assert.equal(classifyWorkflowTimeBucket("invalid-date", now), "older");
  assert.equal(classifyWorkflowTimeBucket(undefined, now), "older");

  // Only today and older present -> yesterday and last7days must be hidden
  const runs: WorkflowRunState[] = [
    makeRun({
      runId: "wf_today_early",
      projectRoomId: "r1",
      updatedAt: new Date(2026, 11, 17, 9, 0, 0).toISOString(),
    }),
    makeRun({
      runId: "wf_today_late",
      projectRoomId: "r1",
      updatedAt: new Date(2026, 11, 17, 14, 30, 0).toISOString(),
    }),
    makeRun({
      runId: "wf_old",
      projectRoomId: "r2",
      updatedAt: sevenDaysAgoLate,
    }),
  ];

  const grouped = groupWorkflowRunsByTime(runs, now);
  assert.deepEqual(
    grouped.map((g) => g.bucket),
    ["today", "older"],
  );
  assert.deepEqual(
    grouped[0].runs.map((r) => r.runId),
    ["wf_today_late", "wf_today_early"],
  );
});

test("filterWorkflowRuns matches project name, slug, task, proposalId, runId combined with status filters", () => {
  const roomsById = buildRoomsByIdMap([
    { id: "room_tedcub", name: "tedcub · 项目 bot" },
    { id: "room_strata", name: "Strata · 项目 bot" },
  ]);

  const runs: WorkflowRunState[] = [
    makeRun({
      runId: "wf_20261217_1633_d37d",
      projectRoomId: "room_tedcub",
      projectSlug: "tedcub",
      proposalId: "20261217-1630-tedcub-workflow-overview-rail",
      task: "左栏新增工作流总览页面",
      status: "running",
    }),
    makeRun({
      runId: "wf_20261217_0900_aaaa",
      projectRoomId: "room_strata",
      projectSlug: "strata-engine",
      proposalId: "20261217-0900-strata-manual-recovery",
      task: "Manual recovery console patch",
      status: "paused",
    }),
    makeRun({
      runId: "wf_20261216_1100_bbbb",
      projectRoomId: "room_strata",
      projectSlug: "strata-engine",
      task: "Fix flaky unit test",
      status: "failed",
    }),
  ];

  const counts = computeWorkflowOverviewCounts(runs);
  assert.deepEqual(counts, {
    all: 3,
    needsHuman: 0,
    unmerged: 0,
    running: 1,
    paused: 1,
    done: 0,
    ended: 1,
  });

  // Search by proposalId
  assert.deepEqual(
    filterWorkflowRuns(runs, { statusFilter: "all", query: "workflow-overview-rail", roomsById }).map(
      (r) => r.runId,
    ),
    ["wf_20261217_1633_d37d"],
  );

  // Search by room display name + status filter
  assert.deepEqual(
    filterWorkflowRuns(runs, { statusFilter: "paused", query: "Strata", roomsById }).map(
      (r) => r.runId,
    ),
    ["wf_20261217_0900_aaaa"],
  );

  // Search by runId substring (case-insensitive)
  assert.deepEqual(
    filterWorkflowRuns(runs, { statusFilter: "ended", query: "BBBB", roomsById }).map(
      (r) => r.runId,
    ),
    ["wf_20261216_1100_bbbb"],
  );

  // Search by task keyword with mismatched status returns empty
  assert.deepEqual(
    filterWorkflowRuns(runs, { statusFilter: "done", query: "工作流总览", roomsById }),
    [],
  );
});

test("describeWorkflowCurrentStageAndRound formats parallel dev, single-side dev, review and final review clearly", () => {
  const parallelDev = makeRun({
    runId: "wf_p",
    projectRoomId: "r1",
    status: "running",
    currentStage: "dev",
    currentRound: 1,
    options: { maxRounds: 5, skipBackend: false, skipFrontend: false } as WorkflowRunState["options"],
  });
  assert.equal(describeWorkflowCurrentStageAndRound(parallelDev, true), "后端 / 前端并行 · 第 1/5 轮");

  const frontendOnly = makeRun({
    runId: "wf_f",
    projectRoomId: "r1",
    status: "running",
    currentStage: "dev",
    currentRound: 2,
    options: { maxRounds: 5, skipBackend: true, skipFrontend: false } as WorkflowRunState["options"],
  });
  assert.equal(describeWorkflowCurrentStageAndRound(frontendOnly, true), "前端开发 · 第 2/5 轮");

  const reviewing = makeRun({
    runId: "wf_rev",
    projectRoomId: "r1",
    status: "running",
    currentStage: "review",
    currentRound: 2,
    options: { maxRounds: 5 } as WorkflowRunState["options"],
  });
  assert.equal(describeWorkflowCurrentStageAndRound(reviewing, true), "独立审阅 · 第 2/5 轮");

  const awaitingFinal = makeRun({
    runId: "wf_fin",
    projectRoomId: "r1",
    status: "awaiting_final_review",
    currentStage: "summary",
    currentRound: 2,
  });
  assert.equal(describeWorkflowCurrentStageAndRound(awaitingFinal, true), "待提交前总审 · 共 2 轮");
});

test("workspace-state persists and restores rail='workflows'", () => {
  const sessionMap = new Map<string, string>();
  const localMap = new Map<string, string>();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    sessionStorage: {
      getItem: (k: string) => sessionMap.get(k) ?? null,
      setItem: (k: string, v: string) => sessionMap.set(k, v),
      removeItem: (k: string) => sessionMap.delete(k),
    },
    localStorage: {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => localMap.set(k, v),
      removeItem: (k: string) => localMap.delete(k),
    },
  };
  try {
    const sampleState: PersistedWorkspaceState = {
      version: 1,
      rail: "workflows",
      selectedContact: null,
      stage: { kind: "room", roomId: "room_cea7ee62" },
      settings: {
        open: false,
        tab: "general",
        subTabs: { dashboard: "overview", sop: "hub", plugins: "ui", archive: "trash" },
      },
      overlays: {
        infoSheet: false,
        summaryBaton: false,
        historySearch: false,
        profilePersonaId: null,
      },
      rightPane: {
        open: false,
        expanded: false,
        tabs: [],
        activeTabId: null,
      },
    };
    savePersistedWorkspaceState(sampleState);
    const loaded = loadPersistedWorkspaceState();
    assert.ok(loaded);
    assert.equal(loaded.rail, "workflows");
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

test("mergeWorkflowStageLivePatch preserves activeStepTitle and liveText across partial deltas in the same execution", () => {
  const startedAt = 1_700_000_000_000;
  const first = mergeWorkflowStageLivePatch(undefined, {
    runId: "wf_live_1",
    stage: "review",
    subRoomId: "sub_r1",
    status: "running",
    activeStepTitle: "独立审阅执行中（codex/gpt-5）",
    startedAt,
  });
  assert.equal(first.activeStepTitle, "独立审阅执行中（codex/gpt-5）");
  assert.equal(first.liveText, undefined);

  // Subsequent streaming text delta omits activeStepTitle -> must preserve previous title
  const second = mergeWorkflowStageLivePatch(first, {
    runId: "wf_live_1",
    stage: "review",
    subRoomId: "sub_r1",
    status: "running",
    liveText: "正在核对契约与边界条件...",
    activeStepTitle: undefined,
    startedAt,
  });
  assert.equal(second.activeStepTitle, "独立审阅执行中（codex/gpt-5）");
  assert.equal(second.liveText, "正在核对契约与边界条件...");

  // Subsequent step update omits liveText -> preserves liveText and updates activeStepTitle
  const third = mergeWorkflowStageLivePatch(second, {
    runId: "wf_live_1",
    stage: "review",
    subRoomId: "sub_r1",
    status: "waiting_approval",
    activeStepTitle: "运行前端测试",
    liveText: undefined,
    startedAt,
  });
  assert.equal(third.activeStepTitle, "运行前端测试");
  assert.equal(third.liveText, "正在核对契约与边界条件...");
  assert.equal(third.status, "waiting_approval");

  // New attempt (different startedAt) clears stale title/text
  const nextAttempt = mergeWorkflowStageLivePatch(third, {
    runId: "wf_live_1",
    stage: "review",
    subRoomId: "sub_r1",
    status: "running",
    liveText: "新一轮输出",
    activeStepTitle: undefined,
    startedAt: startedAt + 5_000,
  });
  assert.equal(nextAttempt.activeStepTitle, undefined);
  assert.equal(nextAttempt.liveText, "新一轮输出");

  // Replacement subRoom clears stale title/text even if startedAt matches
  const nextSubRoom = mergeWorkflowStageLivePatch(third, {
    runId: "wf_live_1",
    stage: "review",
    subRoomId: "sub_r2",
    status: "running",
    activeStepTitle: undefined,
    liveText: undefined,
    startedAt,
  });
  assert.equal(nextSubRoom.activeStepTitle, undefined);
  assert.equal(nextSubRoom.liveText, undefined);
});

test("host_verification gates preserve rail red-dot, status filter, priority ordering, and stage label", () => {
  const autoHostGateRun = makeRun({
    runId: "wf_host_auto",
    projectRoomId: "room_a",
    status: "waiting_gate",
    currentStage: "review",
    currentRound: 2,
    updatedAt: "2026-12-18T08:00:00.000Z",
    activeGate: makeGate({
      gateId: "gate-r2",
      gateKind: "host_verification" as WorkflowGateState["gateKind"],
      reason: "仅剩宿主机验证阻塞",
      humanOnly: false,
      recommendedChoice: "re-review" as WorkflowGateState["recommendedChoice"],
      allowedChoices: [
        "re-review",
        "summarize",
        "stop",
        "instruct-backend",
      ] as WorkflowGateState["allowedChoices"],
    }),
  });

  const humanHostGateRun = makeRun({
    runId: "wf_host_human",
    projectRoomId: "room_a",
    status: "waiting_gate",
    currentStage: "review",
    currentRound: 5,
    updatedAt: "2026-12-18T07:50:00.000Z",
    activeGate: makeGate({
      gateId: "gate-r5",
      gateKind: "host_verification" as WorkflowGateState["gateKind"],
      reason: "bot 自主复审额度已用尽",
      humanOnly: true,
      recommendedChoice: "re-review" as WorkflowGateState["recommendedChoice"],
      allowedChoices: [
        "re-review",
        "summarize",
        "stop",
        "instruct-backend",
      ] as WorkflowGateState["allowedChoices"],
    }),
  });

  const finalReviewRun = makeRun({
    runId: "wf_final_1",
    projectRoomId: "room_a",
    status: "awaiting_final_review",
    currentStage: "summary",
    currentRound: 3,
    updatedAt: "2026-12-18T08:10:00.000Z",
  });

  const runningRun = makeRun({
    runId: "wf_running_1",
    projectRoomId: "room_a",
    status: "running",
    currentStage: "dev",
    currentRound: 1,
    updatedAt: "2026-12-18T08:20:00.000Z",
  });

  // Auto host_verification gate stays in running (sky dot), NOT needs_human (rose dot)
  assert.deepEqual(computeWorkflowRailIndicator([autoHostGateRun]), {
    tone: "running",
    needsHumanCount: 0,
    runningCount: 1,
  });

  // Human-only host_verification gate triggers needs_human (rose dot)
  assert.deepEqual(computeWorkflowRailIndicator([humanHostGateRun]), {
    tone: "needs_human",
    needsHumanCount: 1,
    runningCount: 0,
  });

  // Overview counts and filters match the exact same rule
  const allRuns = [runningRun, autoHostGateRun, finalReviewRun, humanHostGateRun];
  assert.deepEqual(computeWorkflowOverviewCounts(allRuns), {
    all: 4,
    needsHuman: 2,
    unmerged: 1,
    running: 2,
    paused: 0,
    done: 0,
    ended: 0,
  });

  const roomsById = buildRoomsByIdMap([{ id: "room_a", name: "tedcub" }]);
  assert.deepEqual(
    filterWorkflowRuns(allRuns, { statusFilter: "running", query: "", roomsById }).map(
      (r) => r.runId,
    ),
    ["wf_running_1", "wf_host_auto"],
  );
  assert.deepEqual(
    filterWorkflowRuns(allRuns, { statusFilter: "needs_human", query: "", roomsById }).map(
      (r) => r.runId,
    ),
    ["wf_final_1", "wf_host_human"],
  );

  // Priority ordering: human host_verification (0) -> awaiting_final_review (1) -> auto host_verification (2) -> running (3)
  const grouped = groupWorkflowRunsByProject(allRuns, roomsById);
  assert.deepEqual(
    grouped[0].runs.map((r) => r.runId),
    ["wf_host_human", "wf_final_1", "wf_host_auto", "wf_running_1"],
  );

  // Stage label highlights host verification wait clearly
  assert.equal(describeWorkflowCurrentStageAndRound(autoHostGateRun, true), "待宿主验证 · 第 2/5 轮");
  assert.equal(describeWorkflowCurrentStageAndRound(humanHostGateRun, false), "Host Verification · Round 5/5");
});

test("bot_intervention gates keep quiet auto interventions out of human red-dot while escalating humanOnly to top priority", () => {
  const autoBotInterventionRun = makeRun({
    runId: "wf_bot_int_auto",
    projectRoomId: "room_a",
    status: "waiting_gate",
    currentStage: "review",
    currentRound: 2,
    updatedAt: "2026-12-18T12:00:00.000Z",
    options: {
      skipFrontend: false,
      skipBackend: false,
      useWorktree: true,
      baseRef: "main",
      maxRounds: 5,
      gateMode: "bot-auto",
      ...({ maxBotInterventions: 3 } as Record<string, unknown>),
    },
    operationalCounters: {
      botAutoHandoffRetriesUsed: 0,
      botAutoLongTaskContinuesUsed: 0,
      ...({ botInterventionsUsed: 1 } as Record<string, unknown>),
    },
    activeGate: makeGate({
      gateId: "gate-intervention-r2",
      gateKind: "bot_intervention" as WorkflowGateState["gateKind"],
      reason: "连续停滞 2 轮，唤醒项目 bot 根因诊断",
      humanOnly: false,
      recommendedChoice: "re-review" as WorkflowGateState["recommendedChoice"],
      allowedChoices: [
        "instruct-backend",
        "instruct-frontend",
        "fix-all",
        "re-review",
        "stop",
      ] as WorkflowGateState["allowedChoices"],
    }),
  });

  const escalatedBotInterventionRun = makeRun({
    runId: "wf_bot_int_human",
    projectRoomId: "room_a",
    status: "waiting_gate",
    currentStage: "review",
    currentRound: 4,
    updatedAt: "2026-12-18T11:50:00.000Z",
    options: {
      skipFrontend: false,
      skipBackend: false,
      useWorktree: true,
      baseRef: "main",
      maxRounds: 5,
      gateMode: "bot-auto",
      ...({ maxBotInterventions: 3 } as Record<string, unknown>),
    },
    operationalCounters: {
      botAutoHandoffRetriesUsed: 0,
      botAutoLongTaskContinuesUsed: 0,
      ...({ botInterventionsUsed: 3 } as Record<string, unknown>),
    },
    activeGate: makeGate({
      gateId: "gate-intervention-r4",
      gateKind: "bot_intervention" as WorkflowGateState["gateKind"],
      reason: "自主干预额度已耗尽（3/3），转主人拍板",
      humanOnly: true,
      recommendedChoice: "fix-all",
      allowedChoices: [
        "instruct-backend",
        "instruct-frontend",
        "fix-all",
        "re-review",
        "stop",
      ] as WorkflowGateState["allowedChoices"],
    }),
  });

  const finalReviewRun = makeRun({
    runId: "wf_final_bi",
    projectRoomId: "room_a",
    status: "awaiting_final_review",
    currentStage: "summary",
    currentRound: 3,
    updatedAt: "2026-12-18T12:10:00.000Z",
  });

  const runningRun = makeRun({
    runId: "wf_running_bi",
    projectRoomId: "room_a",
    status: "running",
    currentStage: "repair",
    currentRound: 2,
    updatedAt: "2026-12-18T12:20:00.000Z",
  });

  // Non-humanOnly bot_intervention MUST NOT light up human red-dot
  assert.equal(isWorkflowNeedsHuman(autoBotInterventionRun), false);
  assert.equal(isWorkflowRunningOrAutoGate(autoBotInterventionRun), true);
  assert.deepEqual(computeWorkflowRailIndicator([autoBotInterventionRun]), {
    tone: "running",
    needsHumanCount: 0,
    runningCount: 1,
  });

  // Escalated humanOnly bot_intervention MUST light up human red-dot
  assert.equal(isWorkflowNeedsHuman(escalatedBotInterventionRun), true);
  assert.equal(isWorkflowRunningOrAutoGate(escalatedBotInterventionRun), false);
  assert.deepEqual(computeWorkflowRailIndicator([escalatedBotInterventionRun]), {
    tone: "needs_human",
    needsHumanCount: 1,
    runningCount: 0,
  });

  const allRuns = [runningRun, autoBotInterventionRun, finalReviewRun, escalatedBotInterventionRun];
  assert.deepEqual(computeWorkflowOverviewCounts(allRuns), {
    all: 4,
    needsHuman: 2,
    unmerged: 1,
    running: 2,
    paused: 0,
    done: 0,
    ended: 0,
  });

  const roomsById = buildRoomsByIdMap([{ id: "room_a", name: "tedcub" }]);
  assert.deepEqual(
    filterWorkflowRuns(allRuns, { statusFilter: "running", query: "", roomsById }).map(
      (r) => r.runId,
    ),
    ["wf_running_bi", "wf_bot_int_auto"],
  );
  assert.deepEqual(
    filterWorkflowRuns(allRuns, { statusFilter: "needs_human", query: "", roomsById }).map(
      (r) => r.runId,
    ),
    ["wf_final_bi", "wf_bot_int_human"],
  );

  // Priority: human bot_intervention (0) -> awaiting_final_review (1) -> auto bot_intervention (2) -> running (3)
  const grouped = groupWorkflowRunsByProject(allRuns, roomsById);
  assert.deepEqual(
    grouped[0].runs.map((r) => r.runId),
    ["wf_bot_int_human", "wf_final_bi", "wf_bot_int_auto", "wf_running_bi"],
  );

  // Stage label uses current = min(used + 1, max) when non-humanOnly, and used/max when escalated
  assert.equal(
    describeWorkflowCurrentStageAndRound(autoBotInterventionRun, true),
    "项目 bot 诊断干预中（第 2/3 次） · 第 2/5 轮",
  );
  assert.equal(
    describeWorkflowCurrentStageAndRound(autoBotInterventionRun, false),
    "Bot Intervening (2/3) · Round 2/5",
  );
  assert.equal(
    describeWorkflowCurrentStageAndRound(escalatedBotInterventionRun, true),
    "干预已升级主人（已用 3/3 次） · 第 4/5 轮",
  );
  assert.equal(
    describeWorkflowCurrentStageAndRound(escalatedBotInterventionRun, false),
    "Escalated to Human (3/3) · Round 4/5",
  );
});

test("mergeWorkflowRunByRevision and mergeWorkflowRunsSnapshotByRevision ignore stale revisions", () => {
  const escalatedRev5 = makeRun({
    runId: "wf_rev_1",
    projectRoomId: "room_a",
    revision: 5,
    status: "waiting_gate",
    activeGate: makeGate({
      gateId: "gate-intervention-r2",
      gateKind: "bot_intervention" as WorkflowGateState["gateKind"],
      humanOnly: true,
      reason: "已升级主人",
    }),
  });

  const staleAutoRev4 = makeRun({
    runId: "wf_rev_1",
    projectRoomId: "room_a",
    revision: 4,
    status: "waiting_gate",
    activeGate: makeGate({
      gateId: "gate-intervention-r2",
      gateKind: "bot_intervention" as WorkflowGateState["gateKind"],
      humanOnly: false,
      reason: "旧的静默事件",
    }),
  });

  const resolvedRev6 = makeRun({
    runId: "wf_rev_1",
    projectRoomId: "room_a",
    revision: 6,
    status: "running",
    activeGate: null,
  });

  // Stale single update must not revert escalated humanOnly gate
  const afterStaleSingle = mergeWorkflowRunByRevision([escalatedRev5], staleAutoRev4);
  assert.equal(afterStaleSingle[0].revision, 5);
  assert.equal(afterStaleSingle[0].activeGate?.humanOnly, true);

  // Stale snapshot must not revert escalated gate
  const afterStaleSnapshot = mergeWorkflowRunsSnapshotByRevision([escalatedRev5], [staleAutoRev4]);
  assert.equal(afterStaleSnapshot[0].revision, 5);
  assert.equal(afterStaleSnapshot[0].activeGate?.humanOnly, true);

  // Newer revision cleanly replaces old state
  const afterNewer = mergeWorkflowRunByRevision(afterStaleSingle, resolvedRev6);
  assert.equal(afterNewer[0].revision, 6);
  assert.equal(afterNewer[0].status, "running");
  assert.equal(afterNewer[0].activeGate, null);
});

test("mergeWorkflowRunsSnapshotByRevision preserves SSE-added runs and red-dot state when a stale HTTP snapshot arrives late", () => {
  const newNeedsHumanRun = makeRun({
    runId: "wf_new_sse",
    projectRoomId: "room_a",
    revision: 2,
    status: "waiting_gate",
    updatedAt: "2026-12-18T12:15:00.000Z",
    activeGate: makeGate({
      gateId: "gate-human-new",
      gateKind: "bot_intervention" as WorkflowGateState["gateKind"],
      humanOnly: true,
      reason: "SSE 新推入的待人工处理运行",
    }),
  });

  const oldRunRev5 = makeRun({
    runId: "wf_old_existing",
    projectRoomId: "room_a",
    revision: 5,
    status: "running",
    updatedAt: "2026-12-18T12:14:00.000Z",
  });

  const oldRunStaleRev4 = makeRun({
    runId: "wf_old_existing",
    projectRoomId: "room_a",
    revision: 4,
    status: "running",
    updatedAt: "2026-12-18T12:12:00.000Z",
  });

  const oldRunNewerRev6 = makeRun({
    runId: "wf_old_existing",
    projectRoomId: "room_a",
    revision: 6,
    status: "done",
    updatedAt: "2026-12-18T12:16:00.000Z",
  });

  // 1. State after SSE pushes `new` in front of `old`, then a stale HTTP snapshot [old(rev 4)] arrives
  const mergedWithStaleSnapshot = mergeWorkflowRunsSnapshotByRevision(
    [newNeedsHumanRun, oldRunRev5],
    [oldRunStaleRev4],
  );
  assert.deepEqual(
    mergedWithStaleSnapshot.map((r) => r.runId),
    ["wf_new_sse", "wf_old_existing"],
  );
  assert.equal(mergedWithStaleSnapshot[1].revision, 5, "stale old run must not revert newer revision");
  assert.deepEqual(computeWorkflowRailIndicator(mergedWithStaleSnapshot), {
    tone: "needs_human",
    needsHumanCount: 1,
    runningCount: 1,
  });
  assert.deepEqual(computeWorkflowOverviewCounts(mergedWithStaleSnapshot), {
    all: 2,
    needsHuman: 1,
    unmerged: 0,
    running: 1,
    paused: 0,
    done: 0,
    ended: 0,
  });

  // 2. Late snapshot with newer revision for `old` still preserves SSE-added `new`
  const mergedWithNewerOld = mergeWorkflowRunsSnapshotByRevision(
    [newNeedsHumanRun, oldRunRev5],
    [oldRunNewerRev6],
  );
  assert.deepEqual(
    mergedWithNewerOld.map((r) => r.runId),
    ["wf_new_sse", "wf_old_existing"],
  );
  assert.equal(mergedWithNewerOld[1].revision, 6);
  assert.equal(mergedWithNewerOld[1].status, "done");
  assert.deepEqual(computeWorkflowRailIndicator(mergedWithNewerOld), {
    tone: "needs_human",
    needsHumanCount: 1,
    runningCount: 0,
  });

  // 3. Empty late HTTP snapshot must not wipe SSE-added runs
  const mergedWithEmptySnapshot = mergeWorkflowRunsSnapshotByRevision([newNeedsHumanRun], []);
  assert.deepEqual(
    mergedWithEmptySnapshot.map((r) => r.runId),
    ["wf_new_sse"],
  );

  // 4. Same revision falls back to updatedAt timestamp comparison
  const sameRevNewerTs = makeRun({
    runId: "wf_ts_tie",
    projectRoomId: "room_a",
    revision: 3,
    status: "waiting_gate",
    updatedAt: "2026-12-18T12:20:00.000Z",
    activeGate: makeGate({ gateId: "g-newer", humanOnly: true }),
  });
  const sameRevOlderTs = makeRun({
    runId: "wf_ts_tie",
    projectRoomId: "room_a",
    revision: 3,
    status: "running",
    updatedAt: "2026-12-18T12:18:00.000Z",
    activeGate: null,
  });
  const mergedSameRev = mergeWorkflowRunsSnapshotByRevision([sameRevNewerTs], [sameRevOlderTs]);
  assert.equal(mergedSameRev[0].status, "waiting_gate");
  assert.equal(mergedSameRev[0].activeGate?.gateId, "g-newer");
});

test("convergence fuse and bot-auto gates stay out of human red-dot, read custom thresholds, and default safely on legacy runs", () => {
  // C08: Legacy run omitting all 1322 fields falls back to documented defaults
  const legacyRun = makeRun({
    runId: "wf_legacy_1322",
    projectRoomId: "room_a",
    status: "running",
    currentStage: "repair",
    currentRound: 4,
    options: { maxRounds: 5 } as WorkflowRunState["options"],
  });
  const legacyFuse = getWorkflowConvergenceFuseInfo(legacyRun);
  assert.deepEqual(legacyFuse, {
    totalRepairRounds: 4,
    maxTotalRepairRounds: DEFAULT_MAX_TOTAL_REPAIR_ROUNDS,
    consecutiveStagnantBotInterventions: 0,
    maxConsecutiveStagnantBotInterventions: DEFAULT_MAX_CONSECUTIVE_STAGNANT_BOT_INTERVENTIONS,
    triggered: false,
    reason: null,
    fuseSoftRetries: 0,
    humanOnly: false,
  });
  assert.equal(getWorkflowBotSignoff(legacyRun), null);
  assert.equal(
    describeWorkflowCurrentStageAndRound(legacyRun, true),
    "定向返修 · 累计返修 4/15 轮 · 连续无进展干预 0/5 次",
  );

  // D01: Triggered convergence fuse with custom thresholds keeps human red-dot off
  const fuseRun = makeRun({
    runId: "wf_fuse_1322",
    projectRoomId: "room_a",
    status: "waiting_gate",
    currentStage: "review",
    currentRound: 12,
    options: {
      maxRounds: 5,
      gateMode: "bot-auto",
      ...({
        maxTotalRepairRounds: 12,
        maxConsecutiveStagnantBotInterventions: 3,
      } as Record<string, unknown>),
    } as WorkflowRunState["options"],
    operationalCounters: {
      consecutiveStagnantBotInterventions: 2,
    } as unknown as WorkflowRunState["operationalCounters"],
    activeGate: makeGate({
      gateId: "gate-r12",
      gateKind: "review",
      humanOnly: false,
      recommendedChoice: "summarize",
      allowedChoices: ["fix-all", "re-review", "summarize", "stop"],
      authority: {
        gateMode: "bot-auto",
        authority: "project-bot",
        mustEscalateToHuman: false,
        escalationReasons: [],
        allowedBotChoices: ["summarize", "stop", "escalate"],
        ...({
          convergenceFuseTriggered: true,
          convergenceFuseReason: "max_total_repair_rounds",
          fuseSoftRetries: 1,
        } as Record<string, unknown>),
      } as unknown as WorkflowGateState["authority"],
    }),
  });

  const fuseInfo = getWorkflowConvergenceFuseInfo(fuseRun);
  assert.equal(fuseInfo.triggered, true);
  assert.equal(fuseInfo.maxTotalRepairRounds, 12);
  assert.equal(fuseInfo.maxConsecutiveStagnantBotInterventions, 3);
  assert.equal(fuseInfo.consecutiveStagnantBotInterventions, 2);
  assert.equal(fuseInfo.fuseSoftRetries, 1);
  assert.equal(
    formatConvergenceFuseProgress(fuseInfo, true),
    "累计返修 12/12 轮 · 连续无进展干预 2/3 次",
  );
  assert.equal(
    formatConvergenceFuseReason(fuseInfo.reason, true),
    "已达累计返修上限",
  );
  assert.equal(
    formatConvergenceFuseReason("max_consecutive_stagnant_bot_interventions", true),
    "已达连续无进展干预上限",
  );
  assert.equal(isWorkflowNeedsHuman(fuseRun), false);
  assert.equal(isWorkflowRunningOrAutoGate(fuseRun), true);
  assert.deepEqual(computeWorkflowRailIndicator([fuseRun]), {
    tone: "running",
    needsHumanCount: 0,
    runningCount: 1,
  });
  assert.equal(
    describeWorkflowCurrentStageAndRound(fuseRun, true),
    "防烧光收口审查中 · 累计返修 12/12 轮 · 连续无进展干预 2/3 次",
  );

  // Normal bot-auto gate vs real human hard boundary
  const normalBotGate = makeRun({
    runId: "wf_bot_auto_gate",
    projectRoomId: "room_a",
    status: "waiting_gate",
    currentStage: "review",
    currentRound: 6,
    options: {
      maxRounds: 5,
      ...({
        maxTotalRepairRounds: 15,
        maxConsecutiveStagnantBotInterventions: 5,
      } as Record<string, unknown>),
    } as WorkflowRunState["options"],
    operationalCounters: {
      consecutiveStagnantBotInterventions: 1,
    } as unknown as WorkflowRunState["operationalCounters"],
    activeGate: makeGate({
      gateId: "gate-r6",
      gateKind: "review",
      humanOnly: false,
      allowedChoices: ["fix-all", "summarize", "stop"],
    }),
  });
  assert.equal(isWorkflowNeedsHuman(normalBotGate), false);
  assert.equal(
    describeWorkflowCurrentStageAndRound(normalBotGate, true),
    "项目 Bot 自主把关 · 累计返修 6/15 轮 · 连续无进展干预 1/5 次",
  );

  const humanHardBoundary = makeRun({
    runId: "wf_human_hard",
    projectRoomId: "room_a",
    status: "waiting_gate",
    currentStage: "review",
    currentRound: 6,
    activeGate: makeGate({
      gateId: "gate-escalated",
      gateKind: "review",
      humanOnly: true,
      allowedChoices: ["fix-all", "summarize", "stop"],
    }),
  });
  assert.equal(isWorkflowNeedsHuman(humanHardBoundary), true);
  assert.equal(
    describeWorkflowCurrentStageAndRound(humanHardBoundary, true),
    "待主人处理 · 第 6/5 轮",
  );

  // D02: botSignoff parsing and awaiting_final_review description
  const signedFinalRun = makeRun({
    runId: "wf_signed_final",
    projectRoomId: "room_a",
    status: "awaiting_final_review",
    currentStage: "summary",
    currentRound: 8,
    finalReview: {
      summarySubRoomId: null,
      overlappingFiles: [],
      finalizedBy: null,
      finalizedAt: null,
      summaryExcerpt: "总结摘要",
      ...({
        botSignoff: {
          decidedAt: "2026-12-18T14:30:00.000Z",
          round: 8,
          gateId: "gate-r8",
          summary: "核心验收与回归单测均已通过，剩余项为宿主机环境限制，已列入总审风险说明。",
        },
      } as Record<string, unknown>),
    } as WorkflowRunState["finalReview"],
  });
  const signoff = getWorkflowBotSignoff(signedFinalRun);
  assert.ok(signoff);
  assert.equal(signoff.round, 8);
  assert.equal(signoff.gateId, "gate-r8");
  assert.equal(
    describeWorkflowCurrentStageAndRound(signedFinalRun, true),
    "待提交前总审 · Bot 已把关 · 共 8 轮",
  );
});

test("Proposal 1136: semantic display title derivation, Unicode truncation, formatting, and search matching", () => {
  // 1. Unicode truncation never splits surrogate pairs
  const emojiTitle = "🚀工作流语义命名与分支拓扑可视化功能全链路升级验收测试";
  const truncated = truncateUnicode(emojiTitle, 24);
  assert.equal(Array.from(truncated).length, 24);
  assert.ok(truncated.startsWith("🚀工作流语义命名"));

  // 2. Boilerplate prefix stripping
  assert.equal(
    deriveClientWorkflowShortTitle(
      "实施提案 20261218-1136：Tedcub 工作流全链路语义命名与拓扑可视化。其余详细约束...",
    ),
    "Tedcub 工作流全链路语义命名与拓扑可视化",
  );
  assert.equal(
    deriveClientWorkflowShortTitle("请实现：修复登录过期后的重试弹窗；附加测试"),
    "修复登录过期后的重试弹窗",
  );
  assert.equal(
    deriveClientWorkflowShortTitle("   ", "提案中文标题作为保底"),
    "提案中文标题作为保底",
  );

  // 3. Resolution priority: displayTitle > title > derived task > proposalTitle > runId
  const explicitRun = makeRun({
    runId: "wf_20261218_1553_348d",
    projectRoomId: "room_a",
    task: "实施提案 20261218-1136：一大段很长的原始任务描述",
    proposalId: "20261218-1136-tedcub-workflow-semantic-naming-and-worktree-viz",
    ...({
      title: "工作流语义命名与分支拓扑",
      proposalTitle: "Tedcub 工作流全链路语义命名与 Worktree 实时体检",
      displayTitle: "工作流语义命名与分支拓扑",
      proposalPath: "/proposals/20261218-1136.md",
    } as Record<string, unknown>),
  });
  const explicitMeta = resolveWorkflowDisplayMeta(explicitRun);
  assert.equal(explicitMeta.displayTitle, "工作流语义命名与分支拓扑");
  assert.equal(explicitMeta.proposalTitle, "Tedcub 工作流全链路语义命名与 Worktree 实时体检");
  assert.equal(explicitMeta.proposalPath, "/proposals/20261218-1136.md");
  assert.equal(explicitMeta.shortRunId, "348d");
  assert.equal(
    formatWorkflowDisplayLabel(explicitRun),
    "《工作流语义命名与分支拓扑》（wf_20261218_1553_348d） · 提案《Tedcub 工作流全链路语义命名与 Worktree 实时体检》",
  );

  // Duplicate proposalTitle omitted in label
  const sameProposalRun = makeRun({
    runId: "wf_same_0001",
    projectRoomId: "room_a",
    task: "无关任务",
    ...({
      displayTitle: "模型并发扩容",
      proposalTitle: "模型并发扩容",
    } as Record<string, unknown>),
  });
  assert.equal(
    formatWorkflowDisplayLabel(sameProposalRun),
    "《模型并发扩容》（wf_same_0001）",
  );

  // Legacy run without title/displayTitle derives cleanly, and empty task falls back to runId
  const legacyRun = makeRun({
    runId: "wf_legacy_9b68",
    projectRoomId: "room_a",
    task: "实施提案 20261218-0912：双端返修串行防撞车",
  });
  assert.equal(resolveWorkflowDisplayMeta(legacyRun).displayTitle, "双端返修串行防撞车");

  const blankRun = makeRun({
    runId: "wf_blank_0002",
    projectRoomId: "room_a",
    task: "   ",
  });
  assert.equal(resolveWorkflowDisplayMeta(blankRun).displayTitle, "wf_blank_0002");

  // 4. Search matches title, proposalTitle, proposalId, task, projectName, and runId
  const roomsById = buildRoomsByIdMap([{ id: "room_a", name: "tedcub · 项目 bot" }]);
  const runs = [explicitRun, sameProposalRun, legacyRun];
  assert.deepEqual(
    filterWorkflowRuns(runs, { statusFilter: "all", query: "分支拓扑", roomsById }).map((r) => r.runId),
    ["wf_20261218_1553_348d"],
  );
  assert.deepEqual(
    filterWorkflowRuns(runs, { statusFilter: "all", query: "实时体检", roomsById }).map((r) => r.runId),
    ["wf_20261218_1553_348d"],
  );
  assert.deepEqual(
    filterWorkflowRuns(runs, { statusFilter: "all", query: "防撞车 9b68", roomsById }).map((r) => r.runId),
    ["wf_legacy_9b68"],
  );
});

test("Proposal 1147: legacy delivery derivation, unmerged filter, retry idle threshold, latest P2 extraction, and revision-safe SSE merge", () => {
  // 1. Legacy read-time derivation never mutates input and follows contract mapping
  assert.equal(deriveLegacyDeliveryStatus("pending"), "not_ready");
  assert.equal(deriveLegacyDeliveryStatus("running"), "not_ready");
  assert.equal(deriveLegacyDeliveryStatus("waiting_gate"), "not_ready");
  assert.equal(deriveLegacyDeliveryStatus("paused"), "not_ready");
  assert.equal(deriveLegacyDeliveryStatus("awaiting_final_review"), "unmerged");
  assert.equal(deriveLegacyDeliveryStatus("done"), "unmerged");
  assert.equal(deriveLegacyDeliveryStatus("stopped"), "discarded");
  assert.equal(deriveLegacyDeliveryStatus("failed"), "discarded");

  const legacyDoneRun = makeRun({
    runId: "wf_legacy_4c43",
    projectRoomId: "room_a",
    status: "done",
    revision: 5,
    worktrees: {
      backend: { path: "/wt/be", branch: "wf/4c43/be", baseCommit: "abc", status: "active" },
      frontend: null,
    },
  });
  const legacyFrozenCopy = JSON.stringify(legacyDoneRun);
  const resolvedLegacy = resolveWorkflowDeliveryState(legacyDoneRun);
  assert.equal(resolvedLegacy.effectiveStatus, "unmerged");
  assert.equal(resolvedLegacy.delivery, null);
  assert.equal(resolvedLegacy.isDerivedLegacy, true);
  assert.equal(JSON.stringify(legacyDoneRun), legacyFrozenCopy, "derivation must not mutate run");

  // 2. Explicit run.finalReview.delivery takes precedence over derived status
  const makeDelivery = (overrides: Partial<WorkflowDeliveryState>): WorkflowDeliveryState => ({
    status: "unmerged",
    policy: "auto_p2_then_merge",
    approvedBy: null,
    approvedAt: null,
    mergeStartedAt: null,
    mergedAt: null,
    targetBranch: null,
    mergedCommits: [],
    p2Handled: [],
    verificationSummary: null,
    blockedReason: null,
    summary: null,
    updatedAt: "2026-12-19T04:00:00.000Z",
    updatedBy: "system",
    ...overrides,
  });

  const withDelivery = (run: WorkflowRunState, delivery: WorkflowDeliveryState): WorkflowRunState => ({
    ...run,
    finalReview: {
      ...run.finalReview,
      ...({ delivery } as Record<string, unknown>),
    } as WorkflowRunState["finalReview"],
  });

  const awaitingRun = makeRun({
    runId: "wf_awaiting",
    projectRoomId: "room_a",
    status: "awaiting_final_review",
    revision: 10,
  });
  const mergingRun = withDelivery(
    makeRun({ runId: "wf_merging", projectRoomId: "room_a", status: "done", revision: 11 }),
    makeDelivery({
      status: "merging",
      approvedBy: "human",
      approvedAt: "2026-12-19T04:00:00.000Z",
      mergeStartedAt: "2026-12-19T04:00:00.000Z",
      attemptId: "att_01",
      updatedAt: "2026-12-19T04:00:00.000Z",
      updatedBy: "human",
    }),
  );
  const mergedRun = withDelivery(
    makeRun({ runId: "wf_merged", projectRoomId: "room_a", status: "done", revision: 12 }),
    makeDelivery({
      status: "merged",
      approvedBy: "human",
      approvedAt: "2026-12-19T04:00:00.000Z",
      mergeStartedAt: "2026-12-19T04:00:00.000Z",
      mergedAt: "2026-12-19T04:05:00.000Z",
      targetBranch: "main",
      mergedCommits: ["55d91d4abc1234"],
      updatedAt: "2026-12-19T04:05:00.000Z",
      updatedBy: "project-bot",
    }),
  );
  const blockedRun = withDelivery(
    makeRun({ runId: "wf_blocked", projectRoomId: "room_a", status: "done", revision: 13 }),
    makeDelivery({
      status: "merge_blocked",
      approvedBy: "human",
      blockedReason: "types.ts 存在冲突",
      updatedAt: "2026-12-19T04:02:00.000Z",
      updatedBy: "project-bot",
    }),
  );
  const discardedRun = withDelivery(
    makeRun({ runId: "wf_discarded", projectRoomId: "room_a", status: "done", revision: 14 }),
    makeDelivery({
      status: "discarded",
      updatedAt: "2026-12-19T04:03:00.000Z",
      updatedBy: "human",
    }),
  );
  const runningRun = makeRun({
    runId: "wf_running",
    projectRoomId: "room_a",
    status: "running",
    revision: 3,
  });

  assert.equal(getExplicitWorkflowDelivery(mergingRun)?.attemptId, "att_01");
  assert.equal(isWorkflowDeliveryUnmerged(legacyDoneRun), true);
  assert.equal(isWorkflowDeliveryUnmerged(awaitingRun), true);
  assert.equal(isWorkflowDeliveryUnmerged(mergedRun), false);
  assert.equal(isWorkflowDeliveryUnmerged(blockedRun), false);
  assert.equal(isWorkflowDeliveryMerging(mergingRun), true);
  assert.equal(isWorkflowDeliveryBlocked(blockedRun), true);

  // 3. Overview counts & unmerged filter strictly match effectiveStatus === "unmerged"
  const allRuns = [legacyDoneRun, awaitingRun, mergingRun, mergedRun, blockedRun, discardedRun, runningRun];
  const counts = computeWorkflowOverviewCounts(allRuns);
  assert.deepEqual(counts, {
    all: 7,
    needsHuman: 1,
    unmerged: 2,
    running: 1,
    paused: 0,
    done: 5,
    ended: 0,
  });
  const unmergedIds = allRuns
    .filter((r) => matchesWorkflowStatusFilter(r, "unmerged"))
    .map((r) => r.runId);
  assert.deepEqual(unmergedIds, ["wf_legacy_4c43", "wf_awaiting"]);

  // 4. Retry threshold: merge_blocked requires approvedBy=human; merging requires >= 5min idle
  const baseMs = Date.parse("2026-12-19T04:00:00.000Z");
  const unapprovedBlockedRun = withDelivery(
    makeRun({ runId: "wf_blocked_no_auth", projectRoomId: "room_a", status: "done", revision: 13 }),
    makeDelivery({
      status: "merge_blocked",
      approvedBy: null,
      blockedReason: "未授权异常状态",
      updatedAt: "2026-12-19T04:02:00.000Z",
      updatedBy: "system",
    }),
  );
  assert.equal(canRetryWorkflowMerge(blockedRun, baseMs), true);
  assert.equal(canRetryWorkflowMerge(unapprovedBlockedRun, baseMs), false);
  assert.equal(canRetryWorkflowMerge(mergingRun, baseMs + WORKFLOW_MERGE_RETRY_IDLE_MS - 1), false);
  assert.equal(getWorkflowMergeIdleElapsedMs(mergingRun, baseMs + 60_000), 60_000);
  assert.equal(canRetryWorkflowMerge(mergingRun, baseMs + WORKFLOW_MERGE_RETRY_IDLE_MS), true);
  assert.equal(canRetryWorkflowMerge(mergedRun, baseMs + WORKFLOW_MERGE_RETRY_IDLE_MS * 2), false);

  // 4b. Retry is refused when the recorded git evidence is incomplete or truncated
  //     (Runner reuses that evidence and would fail verification with 503 GIT_VERIFY_FAILED).
  const evidenceBase = {
    targetTip: "0123456789abcdef0123456789abcdef01234567",
    fileCount: 3,
    byteCount: 1024,
    files: [],
  };
  const truncatedEvidenceRun = withDelivery(
    makeRun({ runId: "wf_blocked_truncated", projectRoomId: "room_a", status: "done", revision: 15 }),
    makeDelivery({
      status: "merge_blocked",
      approvedBy: "human",
      blockedReason: "待合入文件超过自动采集上限",
      updatedAt: "2026-12-19T04:06:00.000Z",
      updatedBy: "system",
      gitEvidence: { ...evidenceBase, complete: true, truncated: true },
    }),
  );
  const incompleteEvidenceRun = withDelivery(
    makeRun({ runId: "wf_blocked_incomplete", projectRoomId: "room_a", status: "done", revision: 16 }),
    makeDelivery({
      status: "merge_blocked",
      approvedBy: "human",
      blockedReason: "过审工作树的 Git 证据不完整",
      updatedAt: "2026-12-19T04:07:00.000Z",
      updatedBy: "system",
      gitEvidence: { ...evidenceBase, complete: false, truncated: false },
    }),
  );
  const usableEvidenceRun = withDelivery(
    makeRun({ runId: "wf_blocked_ok", projectRoomId: "room_a", status: "done", revision: 17 }),
    makeDelivery({
      status: "merge_blocked",
      approvedBy: "human",
      blockedReason: "合入冲突",
      updatedAt: "2026-12-19T04:08:00.000Z",
      updatedBy: "system",
      gitEvidence: { ...evidenceBase, complete: true, truncated: false },
    }),
  );
  assert.equal(canRetryWorkflowMerge(truncatedEvidenceRun, baseMs), false);
  assert.equal(canRetryWorkflowMerge(incompleteEvidenceRun, baseMs), false);
  assert.equal(canRetryWorkflowMerge(usableEvidenceRun, baseMs), true);

  // 5. Latest review P2 extraction only pulls severity === "P2" from the final review round
  const runWithReviews = makeRun({
    runId: "wf_p2_check",
    projectRoomId: "room_a",
    reviews: [
      {
        round: 1,
        subRoomId: "room_rev_1",
        verdict: "CHANGES_REQUESTED",
        blockingCount: 1,
        noteCount: 1,
        summary: "round 1",
        contractCheck: "ok",
        requiredChecks: [],
        findings: [
          { severity: "P0", owner: "backend", location: "a.ts:1", problem: "p0 old", suggestion: "fix p0" },
          { severity: "P2", owner: "frontend", location: "old.tsx:2", problem: "stale round 1 P2", suggestion: "old hint" },
        ],
        recordedAt: "2026-12-19T03:00:00.000Z",
      },
      {
        round: 2,
        subRoomId: "room_rev_2",
        verdict: "PASS",
        blockingCount: 0,
        noteCount: 1,
        summary: "round 2",
        contractCheck: "ok",
        requiredChecks: [],
        findings: [
          { severity: "P1", owner: "backend", location: "b.ts:5", problem: "not P2", suggestion: "fix p1" },
          { severity: "P2", owner: "frontend", location: "new.tsx:10", problem: "latest P2 item", suggestion: "polish" },
        ],
        recordedAt: "2026-12-19T03:30:00.000Z",
      },
    ],
  });
  assert.deepEqual(
    getLatestReviewP2Findings(runWithReviews).map((f) => f.problem),
    ["latest P2 item"],
  );
  assert.deepEqual(getLatestReviewP2Findings(legacyDoneRun), []);

  // 6. Contract v2 SSE mergeWorkflowDeliveryEventByRevision:
  //    global revision (120) must NEVER clobber per-run runRevision (7 -> 8)
  const runAtRev6 = makeRun({
    runId: "wf_sse_v2",
    projectRoomId: "room_a",
    status: "awaiting_final_review",
    revision: 6,
  });
  const afterRev7 = mergeWorkflowDeliveryEventByRevision([runAtRev6], {
    type: "workflow_delivery_updated",
    revision: 120,
    runRevision: 7,
    runId: "wf_sse_v2",
    projectRoomId: "room_a",
    delivery: makeDelivery({
      status: "merging",
      approvedBy: "human",
      approvedAt: "2026-12-19T04:10:00.000Z",
      mergeStartedAt: "2026-12-19T04:10:00.000Z",
      attemptId: "att_v2_1",
      updatedAt: "2026-12-19T04:10:00.000Z",
      updatedBy: "human",
    }),
  });
  assert.equal(afterRev7.matched, true);
  assert.equal(afterRev7.needsRefresh, false);
  assert.equal(afterRev7.runs[0].status, "done");
  assert.equal(afterRev7.runs[0].currentStage, null);
  assert.equal(afterRev7.runs[0].revision, 7, "must write runRevision=7, never global revision=120");
  assert.equal(resolveWorkflowDeliveryState(afterRev7.runs[0]).effectiveStatus, "merging");

  // Subsequent runRevision=8 cleanly updates run (not blocked by global revision=120)
  const afterRev8 = mergeWorkflowDeliveryEventByRevision(afterRev7.runs, {
    type: "workflow_delivery_updated",
    revision: 121,
    runRevision: 8,
    runId: "wf_sse_v2",
    projectRoomId: "room_a",
    delivery: makeDelivery({
      status: "merged",
      approvedBy: "human",
      approvedAt: "2026-12-19T04:10:00.000Z",
      mergeStartedAt: "2026-12-19T04:10:00.000Z",
      mergedAt: "2026-12-19T04:12:00.000Z",
      targetBranch: "main",
      mergedCommits: ["abcdef123456"],
      updatedAt: "2026-12-19T04:12:00.000Z",
      updatedBy: "project-bot",
    }),
  });
  assert.equal(afterRev8.matched, true);
  assert.equal(afterRev8.needsRefresh, false);
  assert.equal(afterRev8.runs[0].revision, 8);
  assert.equal(resolveWorkflowDeliveryState(afterRev8.runs[0]).effectiveStatus, "merged");

  // Stale runRevision=7 must be ignored even when global revision is much higher (999)
  const afterStaleRunRev = mergeWorkflowDeliveryEventByRevision(afterRev8.runs, {
    type: "workflow_delivery_updated",
    revision: 999,
    runRevision: 7,
    runId: "wf_sse_v2",
    projectRoomId: "room_a",
    delivery: makeDelivery({
      status: "merging",
      updatedAt: "2026-12-19T04:15:00.000Z",
      updatedBy: "human",
    }),
  });
  assert.equal(afterStaleRunRev.matched, true);
  assert.equal(afterStaleRunRev.needsRefresh, false);
  assert.equal(afterStaleRunRev.runs[0].revision, 8);
  assert.equal(resolveWorkflowDeliveryState(afterStaleRunRev.runs[0]).effectiveStatus, "merged");

  // Same runRevision=8 with older updatedAt must be ignored
  const afterOlderSameRev = mergeWorkflowDeliveryEventByRevision(afterRev8.runs, {
    type: "workflow_delivery_updated",
    revision: 122,
    runRevision: 8,
    runId: "wf_sse_v2",
    projectRoomId: "room_a",
    delivery: makeDelivery({
      status: "merge_blocked",
      blockedReason: "old event",
      updatedAt: "2026-12-19T04:11:00.000Z",
      updatedBy: "project-bot",
    }),
  });
  assert.equal(afterOlderSameRev.needsRefresh, false);
  assert.equal(resolveWorkflowDeliveryState(afterOlderSameRev.runs[0]).effectiveStatus, "merged");

  // Legacy compat event missing runRevision must NOT write global revision onto run and MUST request refresh
  const afterMissingRunRev = mergeWorkflowDeliveryEventByRevision(afterRev8.runs, {
    type: "workflow_delivery_updated",
    revision: 500,
    runId: "wf_sse_v2",
    projectRoomId: "room_a",
    delivery: makeDelivery({
      status: "discarded",
      updatedAt: "2026-12-19T04:20:00.000Z",
      updatedBy: "human",
    }),
  });
  assert.equal(afterMissingRunRev.matched, true);
  assert.equal(afterMissingRunRev.needsRefresh, true);
  assert.equal(afterMissingRunRev.runs[0].revision, 8, "missing runRevision must never write global revision");
  assert.equal(resolveWorkflowDeliveryState(afterMissingRunRev.runs[0]).effectiveStatus, "merged");

  // Unknown runId returns matched=false and needsRefresh=true so caller refreshes snapshot
  const unknownEv = mergeWorkflowDeliveryEventByRevision(afterRev8.runs, {
    type: "workflow_delivery_updated",
    revision: 123,
    runRevision: 1,
    runId: "wf_unknown",
    projectRoomId: "room_a",
    delivery: makeDelivery({ status: "merged", updatedAt: "2026-12-19T04:12:00.000Z" }),
  });
  assert.equal(unknownEv.matched, false);
  assert.equal(unknownEv.needsRefresh, true);

  // 7. Round 2 backend alignment: merge_blocked transitions awaiting_final_review -> done
  //    and normalizes/preserves gitEvidence completeness/truncation metadata
  const awaitingTruncatedRun = makeRun({
    runId: "wf_sse_truncated",
    projectRoomId: "room_a",
    status: "awaiting_final_review",
    currentStage: "summary",
    revision: 4,
  });
  const afterTruncatedBlocked = mergeWorkflowDeliveryEventByRevision([awaitingTruncatedRun], {
    type: "workflow_delivery_updated",
    revision: 130,
    runRevision: 5,
    runId: "wf_sse_truncated",
    projectRoomId: "room_a",
    delivery: makeDelivery({
      status: "merge_blocked",
      approvedBy: "human",
      approvedAt: "2026-12-19T05:10:00.000Z",
      attemptId: "att_trunc_1",
      targetBranch: "main",
      blockedReason: "Git 证据采集超出上限，请人工核对后登记。",
      updatedAt: "2026-12-19T05:10:00.000Z",
      updatedBy: "system",
      gitEvidence: {
        targetTip: "0123456789abcdef0123456789abcdef01234567",
        complete: false,
        truncated: true,
        fileCount: 150,
        byteCount: 2048,
        files: [
          {
            path: "packages/web-chat/src/api.ts",
            blob: "fedcba9876543210fedcba9876543210fedcba98",
            mode: "100644",
            role: "frontend",
          },
        ],
      },
    }),
  });
  assert.equal(afterTruncatedBlocked.matched, true);
  assert.equal(afterTruncatedBlocked.needsRefresh, false);
  assert.equal(afterTruncatedBlocked.runs[0].status, "done");
  assert.equal(afterTruncatedBlocked.runs[0].currentStage, null);
  assert.equal(afterTruncatedBlocked.runs[0].revision, 5);
  const parsedEvidence = getExplicitWorkflowDelivery(afterTruncatedBlocked.runs[0])?.gitEvidence;
  assert.deepEqual(parsedEvidence, {
    targetTip: "0123456789abcdef0123456789abcdef01234567",
    complete: false,
    truncated: true,
    fileCount: 150,
    byteCount: 2048,
    files: [
      {
        path: "packages/web-chat/src/api.ts",
        blob: "fedcba9876543210fedcba9876543210fedcba98",
        mode: "100644",
        role: "frontend",
      },
    ],
  });
});
