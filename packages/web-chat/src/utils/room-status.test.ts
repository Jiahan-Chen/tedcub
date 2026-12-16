import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRoomActivityStatusMap,
  computeScrollIntoContainerTop,
  mergeFreshRoomList,
  mergeFreshRoomSnapshot,
  resolveSidebarRevealPlan,
  resolveTerminalUnreadStatus,
  selectCollapsedPinnedRooms,
  sortSidebarRooms,
} from "./room-status";

test("resolveTerminalUnreadStatus marks awaiting_reply even when viewing the active room", () => {
  assert.equal(
    resolveTerminalUnreadStatus({ status: "completed", isViewingNow: true }),
    "awaiting_reply",
  );
  assert.equal(
    resolveTerminalUnreadStatus({ status: "completed", isViewingNow: false }),
    "awaiting_reply",
  );
  assert.equal(
    resolveTerminalUnreadStatus({ status: "error", isViewingNow: true }),
    "error",
  );
  assert.equal(
    resolveTerminalUnreadStatus({ status: "error", isViewingNow: false }),
    "error",
  );
});

test("resolveTerminalUnreadStatus does not mark foreground manual abort, but marks background partial abort", () => {
  assert.equal(
    resolveTerminalUnreadStatus({
      status: "aborted",
      isViewingNow: true,
      partialSaved: true,
    }),
    null,
  );
  assert.equal(
    resolveTerminalUnreadStatus({
      status: "aborted",
      isViewingNow: false,
      partialSaved: true,
    }),
    "awaiting_reply",
  );
  assert.equal(
    resolveTerminalUnreadStatus({
      status: "aborted",
      isViewingNow: false,
      partialSaved: false,
    }),
    null,
  );
});

test("buildRoomActivityStatusMap prioritizes live typing/approval over unread and reveals awaiting_reply after turn ends", () => {
  const whileRunning = buildRoomActivityStatusMap(
    { room_a: "typing" },
    { room_a: "awaiting_reply", room_b: "awaiting_reply" },
  );
  assert.equal(whileRunning.room_a, "typing");
  assert.equal(whileRunning.room_b, "awaiting_reply");

  const afterComplete = buildRoomActivityStatusMap(
    {},
    { room_a: "awaiting_reply", room_b: "awaiting_reply" },
  );
  assert.equal(afterComplete.room_a, "awaiting_reply");
  assert.equal(afterComplete.room_b, "awaiting_reply");

  const afterAcknowledge = buildRoomActivityStatusMap({}, { room_b: "awaiting_reply" });
  assert.equal(afterAcknowledge.room_a, undefined);
  assert.equal(afterAcknowledge.room_b, "awaiting_reply");
});

test("buildRoomActivityStatusMap prioritizes waiting_schedule over awaiting_reply, and typing/approval over waiting_schedule", () => {
  const waiting = buildRoomActivityStatusMap(
    {},
    { room_a: "awaiting_reply", room_b: "error" },
    [],
    ["room_a", "room_b", "room_c"],
  );
  assert.equal(waiting.room_a, "waiting_schedule");
  assert.equal(waiting.room_b, "error");
  assert.equal(waiting.room_c, "waiting_schedule");

  const resumedTyping = buildRoomActivityStatusMap(
    { room_a: "typing" },
    { room_a: "awaiting_reply" },
    [],
    ["room_a"],
  );
  assert.equal(resumedTyping.room_a, "typing");
});

test("sortSidebarRooms separates pinned/unpinned zones and sorts both by latest activation time", () => {
  const pinnedEarlierChattedNow = {
    id: "pin_a",
    pinned: true,
    pinnedAt: "2026-12-10T01:00:00Z",
    updatedAt: "2026-12-12T10:00:00Z",
  };
  const pinnedLaterIdle = {
    id: "pin_b",
    pinned: true,
    pinnedAt: "2026-12-11T09:00:00Z",
    updatedAt: "2026-12-11T09:00:00Z",
  };
  const pinnedTypingNow = {
    id: "pin_c",
    pinned: true,
    pinnedAt: "2026-12-09T01:00:00Z",
    updatedAt: "2026-12-09T01:00:00Z",
  };
  const unpinnedNewer = {
    id: "unpin_a",
    pinned: false,
    updatedAt: "2026-12-12T12:00:00Z",
  };
  const unpinnedOlderTyping = {
    id: "unpin_b",
    pinned: false,
    updatedAt: "2026-12-12T08:00:00Z",
  };

  const sorted = sortSidebarRooms(
    [pinnedLaterIdle, unpinnedNewer, pinnedEarlierChattedNow, unpinnedOlderTyping, pinnedTypingNow],
    {
      roomStatusMap: {
        pin_c: "typing",
        unpin_b: "typing",
      },
      activeStartedAtByRoom: {
        pin_c: Date.parse("2026-12-12T11:00:00Z"),
        // Background task started at 08:00, while unpin_a chatted more recently at 12:00
        unpin_b: Date.parse("2026-12-12T08:00:00Z"),
      },
    },
  );

  assert.deepEqual(
    sorted.map((r) => r.id),
    ["pin_c", "pin_a", "pin_b", "unpin_a", "unpin_b"],
  );
});

test("sortSidebarRooms keeps newly pinned old room at top until another pinned room activates", () => {
  const newlyPinned = {
    id: "pin_new",
    pinned: true,
    pinnedAt: "2026-12-12T10:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  };
  const olderPinned = {
    id: "pin_old",
    pinned: true,
    pinnedAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-12T09:00:00Z",
  };

  assert.deepEqual(
    sortSidebarRooms([olderPinned, newlyPinned]).map((r) => r.id),
    ["pin_new", "pin_old"],
  );

  // Once olderPinned starts typing / gets a reply after 10:00, it moves above newlyPinned
  assert.deepEqual(
    sortSidebarRooms([olderPinned, newlyPinned], {
      activeStartedAtByRoom: { pin_old: Date.parse("2026-12-12T10:05:00Z") },
    }).map((r) => r.id),
    ["pin_old", "pin_new"],
  );
});

test("sortSidebarRooms and selectCollapsedPinnedRooms preserve awaiting_reply priority", () => {
  const rooms = [
    { id: "r1", pinned: true, pinnedAt: "2026-12-11T01:00:00Z", updatedAt: "2026-12-11T01:00:00Z" },
    { id: "r2", pinned: true, pinnedAt: "2026-12-11T02:00:00Z", updatedAt: "2026-12-11T02:00:00Z" },
    { id: "r3", pinned: true, pinnedAt: "2026-12-11T03:00:00Z", updatedAt: "2026-12-11T03:00:00Z" },
  ];
  const collapsed = selectCollapsedPinnedRooms(rooms, {
    activeRoomId: "r1",
    roomStatusMap: { r2: "awaiting_reply" },
    limit: 2,
  });
  assert.deepEqual(
    collapsed.map((r) => r.id),
    ["r1", "r2"],
  );

  const sixPinnedRooms = [
    { id: "p1", pinned: true, pinnedAt: "2026-12-11T01:00:00Z", updatedAt: "2026-12-11T01:00:00Z" },
    { id: "p2", pinned: true, pinnedAt: "2026-12-11T02:00:00Z", updatedAt: "2026-12-11T02:00:00Z" },
    { id: "p3", pinned: true, pinnedAt: "2026-12-11T03:00:00Z", updatedAt: "2026-12-11T03:00:00Z" },
    { id: "p4", pinned: true, pinnedAt: "2026-12-11T04:00:00Z", updatedAt: "2026-12-11T04:00:00Z" },
    { id: "p5", pinned: true, pinnedAt: "2026-12-11T05:00:00Z", updatedAt: "2026-12-11T05:00:00Z" },
    { id: "p6", pinned: true, pinnedAt: "2026-12-11T06:00:00Z", updatedAt: "2026-12-11T06:00:00Z" },
  ];
  assert.deepEqual(
    selectCollapsedPinnedRooms(sixPinnedRooms).map((r) => r.id),
    ["p1", "p2", "p3", "p4", "p5"],
  );

  const sortedFreshTyping = sortSidebarRooms(
    [
      { id: "idle_newer", updatedAt: "2026-12-11T05:00:00Z" },
      { id: "typing_older", updatedAt: "2026-12-11T01:00:00Z" },
    ],
    {
      roomStatusMap: { typing_older: "typing" },
      activeStartedAtByRoom: { typing_older: Date.parse("2026-12-11T06:00:00Z") },
    },
  );
  assert.deepEqual(
    sortedFreshTyping.map((r) => r.id),
    ["typing_older", "idle_newer"],
  );

  const sortedStaleTyping = sortSidebarRooms(
    [
      { id: "idle_newer", updatedAt: "2026-12-11T05:00:00Z" },
      { id: "typing_older", updatedAt: "2026-12-11T01:00:00Z" },
    ],
    {
      roomStatusMap: { typing_older: "typing" },
      activeStartedAtByRoom: { typing_older: Date.parse("2026-12-11T01:00:00Z") },
    },
  );
  assert.deepEqual(
    sortedStaleTyping.map((r) => r.id),
    ["idle_newer", "typing_older"],
  );
});

test("resolveSidebarRevealPlan only scrolls when pendingRoomId is set and never after cleared", () => {
  assert.deepEqual(
    resolveSidebarRevealPlan({
      pendingRoomId: null,
      activeRoomId: "r1",
      draftMode: false,
      totalMainRooms: 10,
      pinnedRoomIds: ["r1"],
      unpinnedRoomIds: ["r2", "r3"],
      visibleLimit: 50,
      pageSize: 50,
    }),
    { action: "clear" },
  );

  assert.deepEqual(
    resolveSidebarRevealPlan({
      pendingRoomId: "r1",
      activeRoomId: "r1",
      draftMode: false,
      totalMainRooms: 0,
      pinnedRoomIds: [],
      unpinnedRoomIds: [],
      visibleLimit: 50,
      pageSize: 50,
    }),
    { action: "noop" },
  );

  assert.deepEqual(
    resolveSidebarRevealPlan({
      pendingRoomId: "r60",
      activeRoomId: "r60",
      draftMode: false,
      totalMainRooms: 80,
      pinnedRoomIds: [],
      unpinnedRoomIds: Array.from({ length: 80 }, (_, i) => `r${i}`),
      visibleLimit: 50,
      pageSize: 50,
    }),
    { action: "expand", nextVisibleLimit: 110 },
  );

  assert.deepEqual(
    resolveSidebarRevealPlan({
      pendingRoomId: "r60",
      activeRoomId: "r60",
      draftMode: false,
      totalMainRooms: 80,
      pinnedRoomIds: [],
      unpinnedRoomIds: Array.from({ length: 80 }, (_, i) => `r${i}`),
      visibleLimit: 110,
      pageSize: 50,
    }),
    { action: "scroll", roomId: "r60" },
  );
});

test("computeScrollIntoContainerTop minimally adjusts scrollTop within visible bounds", () => {
  assert.equal(
    computeScrollIntoContainerTop({
      scrollTop: 300,
      containerTop: 100,
      containerBottom: 500,
      itemTop: 200,
      itemBottom: 250,
    }),
    null,
  );
  assert.equal(
    computeScrollIntoContainerTop({
      scrollTop: 300,
      containerTop: 100,
      containerBottom: 500,
      itemTop: 60,
      itemBottom: 110,
    }),
    260,
  );
  assert.equal(
    computeScrollIntoContainerTop({
      scrollTop: 300,
      containerTop: 100,
      containerBottom: 500,
      itemTop: 480,
      itemBottom: 540,
    }),
    340,
  );
  assert.equal(
    computeScrollIntoContainerTop({
      scrollTop: 300,
      containerTop: 0,
      containerBottom: 0,
      itemTop: -20,
      itemBottom: 20,
    }),
    null,
  );
});

test("mergeFreshRoomSnapshot and mergeFreshRoomList protect mid-turn pin against stale snapshots", () => {
  type TestRoom = { id: string; name: string; pinned?: boolean; pinnedAt?: string; updatedAt: string };
  const staleUnpinned: TestRoom = {
    id: "r_draft",
    name: "新搭档",
    pinned: false,
    updatedAt: "2026-12-13T10:00:00.000Z",
  };
  const freshPinned: TestRoom = {
    id: "r_draft",
    name: "新搭档",
    pinned: true,
    pinnedAt: "2026-12-13T10:00:02.000Z",
    updatedAt: "2026-12-13T10:00:02.000Z",
  };

  // Stale speaker_resolved / turn_status frame carrying older updatedAt must NOT revert pin
  assert.deepEqual(mergeFreshRoomSnapshot(freshPinned, staleUnpinned), freshPinned);

  // In-flight pin mutation overrides even a newer server snapshot until PATCH settles
  const midTurnEmergedUnpinned: TestRoom = {
    id: "r_draft",
    name: "研发助手",
    pinned: false,
    updatedAt: "2026-12-13T10:00:05.000Z",
  };
  const preservedWhilePending = mergeFreshRoomSnapshot(freshPinned, midTurnEmergedUnpinned, {
    pendingPin: true,
  });
  assert.equal(preservedWhilePending.pinned, true);
  assert.equal(preservedWhilePending.pinnedAt, "2026-12-13T10:00:02.000Z");
  assert.equal(preservedWhilePending.name, "研发助手");

  // Unpinning mid-turn also stays protected while PATCH is in flight
  const unpinnedWhilePending = mergeFreshRoomSnapshot(freshPinned, freshPinned, {
    pendingPin: false,
  });
  assert.equal(unpinnedWhilePending.pinned, false);
  assert.equal(unpinnedWhilePending.pinnedAt, undefined);

  // Once pin is persisted on server, newer persona_initialized snapshot preserves pin & updates name
  const emergedPinned: TestRoom = {
    id: "r_draft",
    name: "研发助手",
    pinned: true,
    pinnedAt: "2026-12-13T10:00:02.000Z",
    updatedAt: "2026-12-13T10:00:06.000Z",
  };
  assert.deepEqual(mergeFreshRoomSnapshot(freshPinned, emergedPinned), emergedPinned);

  // Reconciling full room list preserves pending pin and newer timestamps per room
  const reconciled = mergeFreshRoomList<TestRoom>(
    [staleUnpinned, { id: "r_other", name: "普通房", pinned: false, updatedAt: "2026-12-13T10:00:03.000Z" }],
    [freshPinned, { id: "r_other", name: "普通房", pinned: false, updatedAt: "2026-12-13T10:00:01.000Z" }],
    { r_other: { pinned: true } },
  );
  assert.equal(reconciled[0].pinned, true);
  assert.equal(reconciled[1].pinned, true);
  assert.ok(reconciled[1].pinnedAt);
});

test("mergeFreshRoomSnapshot preserves full segment history against projected 1-segment snapshots", () => {
  type RichSeg = {
    segmentId: string;
    index: number;
    estimatedTokens: number;
    hotContextSnapshot?: string;
    topicSummary?: string;
  };
  type RichRoom = {
    id: string;
    updatedAt: string;
    activeSegmentId: string;
    segmentCount?: number;
    segments: RichSeg[];
  };

  const fullSegments: RichSeg[] = Array.from({ length: 13 }, (_, i) => ({
    segmentId: `seg_${String(i + 1).padStart(3, "0")}`,
    index: i + 1,
    estimatedTokens: 1000 + i * 100,
    hotContextSnapshot: `heavy-snapshot-${i + 1}`,
  }));

  const fullRoom: RichRoom = {
    id: "room_long",
    updatedAt: "2026-12-16T14:00:00.000Z",
    activeSegmentId: "seg_013",
    segments: fullSegments,
  };

  // Same-timestamp slim list/SSE payload (1 segment + segmentCount=13) must NOT wipe 13 segments
  const sameTsProjected: RichRoom = {
    id: "room_long",
    updatedAt: "2026-12-16T14:00:00.000Z",
    activeSegmentId: "seg_013",
    segmentCount: 13,
    segments: [{ segmentId: "seg_013", index: 13, estimatedTokens: 2200 }],
  };
  const mergedSameTs = mergeFreshRoomSnapshot(fullRoom, sameTsProjected);
  assert.equal(mergedSameTs.segments.length, 13);
  assert.equal(mergedSameTs.segmentCount, 13);
  assert.equal(mergedSameTs.segments[12].hotContextSnapshot, "heavy-snapshot-13");

  // Newer-timestamp slim SSE payload updates active segment tokens & appends rollover segment without dropping history
  const newerRolloverProjected: RichRoom = {
    id: "room_long",
    updatedAt: "2026-12-16T14:05:00.000Z",
    activeSegmentId: "seg_014",
    segmentCount: 14,
    segments: [{ segmentId: "seg_014", index: 14, estimatedTokens: 320, topicSummary: "new seg" }],
  };
  const mergedRollover = mergeFreshRoomSnapshot(fullRoom, newerRolloverProjected);
  assert.equal(mergedRollover.segments.length, 14);
  assert.equal(mergedRollover.segmentCount, 14);
  assert.equal(mergedRollover.activeSegmentId, "seg_014");
  assert.equal(mergedRollover.segments[13].topicSummary, "new seg");
  assert.equal(mergedRollover.segments[0].hotContextSnapshot, "heavy-snapshot-1");

  // Upgrading a 1-segment projected cache with a full GET /api/rooms/:id response (even same updatedAt) replaces with all 13 segments
  const upgraded = mergeFreshRoomSnapshot(sameTsProjected, fullRoom);
  assert.equal(upgraded.segments.length, 13);
  assert.equal(upgraded.segments[12].hotContextSnapshot, "heavy-snapshot-13");

  // Genuine server reset/shrink (segmentCount drops to 1 and matches segments.length) does not resurrect old history
  const resetRoom: RichRoom = {
    id: "room_long",
    updatedAt: "2026-12-16T14:10:00.000Z",
    activeSegmentId: "seg_001_fresh",
    segmentCount: 1,
    segments: [{ segmentId: "seg_001_fresh", index: 1, estimatedTokens: 0 }],
  };
  const mergedReset = mergeFreshRoomSnapshot(fullRoom, resetRoom);
  assert.equal(mergedReset.segments.length, 1);
  assert.equal(mergedReset.segmentCount, 1);
  assert.equal(mergedReset.segments[0].segmentId, "seg_001_fresh");
});
