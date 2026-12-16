/**
 * Layer 1 Sidebar Room Activity State Machine
 *
 * Explicit lifecycle for the status line under each room/persona in the left sidebar:
 *
 *   idle (shows last message preview)
 *     ──(turn starts)──▶ typing (green "正在打字...")
 *     ──(background approval needed)──▶ waiting_approval (orange "等待确认" + pulsing dot)
 *     ──(approval resolved)──▶ typing
 *     ──(active detached background job / PID check)──▶ background_running (teal "后台运行中" + stopwatch)
 *     ──(queued behind host compute traffic light)──▶ resource_queued (amber "算力排队中" + queue pos/timer)
 *     ──(active programmatic wait schedule pending)──▶ waiting_schedule (amber "正在等待" + countdown)
 *     ──(turn completes with no active schedule)──▶ awaiting_reply (orange "有新回复" + orange dot)
 *     ──(turn fails, whether viewing or away)──▶ error (rose "回复异常" + dot)
 *     ──(user clicks room, interacts in chat/composer, or sends follow-up)──▶ idle
 */

export type RoomActivityStatus =
  | "idle"
  | "typing"
  | "waiting_approval"
  | "background_running"
  | "resource_queued"
  | "waiting_schedule"
  | "awaiting_reply"
  | "error";

export type LiveRoomTurnStatus = "typing" | "waiting_approval";
export type UnreadRoomStatus = "awaiting_reply" | "error";
export type TerminalTurnStatus = "completed" | "aborted" | "error";

/**
 * Resolves the sidebar unread badge status when a turn ends.
 * - `completed` always surfaces `"awaiting_reply"` (including for the currently open room)
 *   until the user clicks the room, clicks/types in the chat/composer, or sends the next turn.
 * - `error` always surfaces `"error"` until acknowledged.
 * - `aborted` only surfaces `"awaiting_reply"` when user is away and partial output was saved
 *   so manual Stop in the foreground does not trigger a "New reply" badge.
 */
export function resolveTerminalUnreadStatus(params: {
  status: TerminalTurnStatus;
  isViewingNow: boolean;
  partialSaved?: boolean;
}): UnreadRoomStatus | null {
  if (params.status === "completed") return "awaiting_reply";
  if (params.status === "error") return "error";
  if (params.status === "aborted" && !params.isViewingNow && params.partialSaved) {
    return "awaiting_reply";
  }
  return null;
}

const UNREAD_STATUS_STORAGE_KEY = "tedcub_sidebar_unread_room_status_v1";

export function loadUnreadRoomStatuses(): Record<string, UnreadRoomStatus> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(UNREAD_STATUS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, UnreadRoomStatus> = {};
    for (const [roomId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (roomId && (value === "awaiting_reply" || value === "error")) {
        out[roomId] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveUnreadRoomStatuses(map: Record<string, UnreadRoomStatus>): void {
  if (typeof window === "undefined") return;
  try {
    const keys = Object.keys(map);
    if (keys.length === 0) {
      window.localStorage.removeItem(UNREAD_STATUS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(UNREAD_STATUS_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function buildRoomActivityStatusMap(
  liveByRoom: Record<string, LiveRoomTurnStatus>,
  unreadByRoom: Record<string, UnreadRoomStatus>,
  extraTypingRoomIds: string[] = [],
  waitingScheduleRoomIds: string[] = [],
  resourceQueuedRoomIds: string[] = [],
  backgroundRunningRoomIds: string[] = [],
): Record<string, RoomActivityStatus> {
  const result: Record<string, RoomActivityStatus> = {};

  for (const [roomId, status] of Object.entries(unreadByRoom)) {
    result[roomId] = status;
  }

  for (const roomId of waitingScheduleRoomIds) {
    if (roomId && result[roomId] !== "error") {
      result[roomId] = "waiting_schedule";
    }
  }

  for (const roomId of resourceQueuedRoomIds) {
    if (roomId && result[roomId] !== "error") {
      result[roomId] = "resource_queued";
    }
  }

  for (const roomId of backgroundRunningRoomIds) {
    if (roomId && result[roomId] !== "error") {
      result[roomId] = "background_running";
    }
  }

  for (const roomId of extraTypingRoomIds) {
    if (roomId) {
      result[roomId] = "typing";
    }
  }

  for (const [roomId, status] of Object.entries(liveByRoom)) {
    result[roomId] = status;
  }

  return result;
}

export function isActiveRoomStatus(status?: RoomActivityStatus): boolean {
  return status === "typing" || status === "waiting_approval";
}

export const PINNED_COLLAPSED_LIMIT = 5;

const COLLAPSED_PINNED_STATUS_PRIORITY: Record<RoomActivityStatus, number> = {
  waiting_approval: 4,
  typing: 3,
  background_running: 2,
  resource_queued: 2,
  waiting_schedule: 2,
  error: 1,
  awaiting_reply: 1,
  idle: 0,
};

/**
 * Selects up to `limit` (default 5) pinned rooms to remain visible when the pinned block is collapsed.
 * Priority:
 *   1. Currently selected room (`activeRoomId`, when not in draft mode)
 *   2. Active / attention-needed rooms (`waiting_approval` > `typing` > `error` / `awaiting_reply`)
 *   3. Remaining pinned rooms in their normal pinned-list order
 * Returned rooms preserve their original relative order in `pinnedRooms` so rows never jump around.
 */
export function selectCollapsedPinnedRooms<T extends { id: string }>(
  pinnedRooms: T[],
  options?: {
    activeRoomId?: string;
    roomStatusMap?: Record<string, RoomActivityStatus>;
    typingRoomSet?: Set<string>;
    limit?: number;
  },
): T[] {
  const limit = Math.max(1, options?.limit ?? PINNED_COLLAPSED_LIMIT);
  if (pinnedRooms.length <= limit) return pinnedRooms;

  const activeRoomId = options?.activeRoomId;
  const roomStatusMap = options?.roomStatusMap;
  const typingRoomSet = options?.typingRoomSet;

  const getRank = (room: T): number => {
    if (activeRoomId && room.id === activeRoomId) return 10;
    const status =
      roomStatusMap?.[room.id] ?? (typingRoomSet?.has(room.id) ? "typing" : "idle");
    return COLLAPSED_PINNED_STATUS_PRIORITY[status] ?? 0;
  };

  const indexed = pinnedRooms.map((room, index) => ({
    room,
    index,
    rank: getRank(room),
  }));

  indexed.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    return a.index - b.index;
  });

  const chosenIndices = new Set(indexed.slice(0, limit).map((item) => item.index));
  return pinnedRooms.filter((_, index) => chosenIndices.has(index));
}

function parseIsoMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Resolves the latest activation timestamp (ms) for a room so both pinned and unpinned
 * sections sort identically by most recent conversation activity:
 * - starts immediately from turn start / user message (`activeStartedAtByRoom`)
 * - updates on every persisted message / reply / edit (`updatedAt`)
 * - includes `pinnedAt` for pinned rooms so newly pinning an older chat places it at the top
 *   of the pinned section until another pinned chat becomes active more recently.
 */
export function resolveRoomSortTimestamp(
  room: { id: string; pinned?: boolean; pinnedAt?: string; updatedAt: string },
  activeStartedAtByRoom?: Record<string, number>,
): number {
  const updatedMs = parseIsoMs(room.updatedAt);
  const activeStartedMs = activeStartedAtByRoom?.[room.id] ?? 0;
  const pinnedMs = room.pinned ? parseIsoMs(room.pinnedAt) : 0;
  return Math.max(updatedMs, activeStartedMs, pinnedMs);
}

/**
 * Deterministic 2-zone sidebar comparator:
 * 1. Pinned rooms stay strictly separated at the top; unpinned rooms stay below.
 * 2. Within BOTH zones, rooms are ordered identically by latest activation timestamp
 *    (`max(updatedAt, activeStartedAt, pinned ? pinnedAt : 0)` desc) so starting a chat,
 *    sending a message, typing, requesting approval, or receiving a reply immediately
 *    moves that chat to the top of its zone without letting stale background runs block
 *    newer conversations.
 */
export function sortSidebarRooms<
  T extends { id: string; pinned?: boolean; pinnedAt?: string; updatedAt: string },
>(
  rooms: T[],
  options?: {
    roomStatusMap?: Record<string, RoomActivityStatus>;
    typingRoomSet?: Set<string>;
    activeStartedAtByRoom?: Record<string, number>;
  },
): T[] {
  const roomStatusMap = options?.roomStatusMap;
  const typingRoomSet = options?.typingRoomSet;
  const activeStartedAtByRoom = options?.activeStartedAtByRoom;

  const isRunning = (roomId: string): boolean => {
    const status =
      roomStatusMap?.[roomId] ?? (typingRoomSet?.has(roomId) ? "typing" : "idle");
    return isActiveRoomStatus(status);
  };

  return [...rooms].sort((a, b) => {
    const aPin = a.pinned ? 1 : 0;
    const bPin = b.pinned ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;

    const aSortTs = resolveRoomSortTimestamp(a, activeStartedAtByRoom);
    const bSortTs = resolveRoomSortTimestamp(b, activeStartedAtByRoom);
    if (bSortTs !== aSortTs) return bSortTs - aSortTs;

    // Fallback tie-breaker when no explicit activeStartedAt was provided for a live-typing room
    const aActive = isRunning(a.id) ? 1 : 0;
    const bActive = isRunning(b.id) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;

    const rawCmp = b.updatedAt.localeCompare(a.updatedAt);
    if (rawCmp !== 0) return rawCmp;
    return a.id.localeCompare(b.id);
  });
}

export type SidebarRevealPlan =
  | { action: "noop" }
  | { action: "clear" }
  | { action: "expand"; nextVisibleLimit: number }
  | { action: "scroll"; roomId: string };

/**
 * Decides whether the sidebar should expand pagination or scroll a newly selected room
 * into view. Returns `"clear"` / `"noop"` unless `pendingRoomId` is actively awaiting
 * reveal for the current selection, so background room/status refreshes never yank the
 * user's scroll position back to the active room.
 */
export function resolveSidebarRevealPlan(params: {
  pendingRoomId: string | null;
  activeRoomId: string;
  draftMode: boolean;
  totalMainRooms: number;
  pinnedRoomIds: readonly string[];
  unpinnedRoomIds: readonly string[];
  visibleLimit: number;
  pageSize: number;
}): SidebarRevealPlan {
  if (!params.pendingRoomId || params.draftMode || !params.activeRoomId) {
    return { action: "clear" };
  }
  if (params.pendingRoomId !== params.activeRoomId) {
    return { action: "clear" };
  }
  if (params.totalMainRooms === 0) {
    return { action: "noop" };
  }
  if (params.pinnedRoomIds.includes(params.activeRoomId)) {
    return { action: "scroll", roomId: params.activeRoomId };
  }
  const unpinnedIdx = params.unpinnedRoomIds.indexOf(params.activeRoomId);
  if (unpinnedIdx === -1) {
    return { action: "clear" };
  }
  if (unpinnedIdx >= params.visibleLimit) {
    return { action: "expand", nextVisibleLimit: unpinnedIdx + params.pageSize };
  }
  return { action: "scroll", roomId: params.activeRoomId };
}

/**
 * Computes the new `scrollTop` needed to minimally bring an item rect inside a scroll
 * container's viewport without scrolling ancestor containers. Returns `null` when already
 * visible or when the container is hidden (`height <= 0`).
 */
export function computeScrollIntoContainerTop(params: {
  scrollTop: number;
  containerTop: number;
  containerBottom: number;
  itemTop: number;
  itemBottom: number;
}): number | null {
  if (params.containerBottom - params.containerTop <= 0) return null;
  if (params.itemTop < params.containerTop) {
    return Math.max(0, params.scrollTop + (params.itemTop - params.containerTop));
  }
  if (params.itemBottom > params.containerBottom) {
    return Math.max(0, params.scrollTop + (params.itemBottom - params.containerBottom));
  }
  return null;
}

type SegmentSnapshotLike = {
  segmentId: string;
};

type RoomSnapshotLike = {
  id: string;
  updatedAt: string;
  pinned?: boolean;
  pinnedAt?: string;
  activeSegmentId?: string;
  segments?: ReadonlyArray<SegmentSnapshotLike>;
  segmentCount?: number;
};

function mergeSegmentFields<S extends SegmentSnapshotLike>(older: S, newer: S): S {
  const merged: Record<string, unknown> = { ...(older as Record<string, unknown>) };
  for (const [key, value] of Object.entries(newer as Record<string, unknown>)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged as S;
}

function isProjectedRoomSnapshot(
  existing: RoomSnapshotLike,
  incoming: RoomSnapshotLike,
  sameTimestamp: boolean,
): boolean {
  const existingSegs = existing.segments;
  const incomingSegs = incoming.segments;
  if (!Array.isArray(existingSegs) || !Array.isArray(incomingSegs)) return false;

  if (typeof incoming.segmentCount === "number" && incomingSegs.length < incoming.segmentCount) {
    return true;
  }

  if (
    sameTimestamp &&
    existingSegs.length > incomingSegs.length &&
    (incoming.segmentCount === undefined || incoming.segmentCount >= existingSegs.length)
  ) {
    return true;
  }

  if (
    incomingSegs.length <= 1 &&
    existingSegs.length > incomingSegs.length &&
    (incoming.segmentCount === undefined || incoming.segmentCount >= existingSegs.length)
  ) {
    return true;
  }

  return false;
}

function mergeRoomSegments<T extends RoomSnapshotLike>(
  existing: T,
  incoming: T,
  base: T,
  sameTimestamp: boolean,
): T {
  const existingSegs = existing.segments;
  const incomingSegs = incoming.segments;
  if (!Array.isArray(existingSegs) || !Array.isArray(incomingSegs)) {
    return base;
  }

  // When existing wins (older incoming timestamp), only preserve existing segments and ensure
  // segmentCount never shrinks below the known count.
  if (base === existing) {
    const knownCount = Math.max(
      existing.segmentCount ?? 0,
      existingSegs.length,
    );
    if (existing.segmentCount !== undefined && existing.segmentCount >= knownCount) {
      return base;
    }
    return existing.segmentCount !== undefined
      ? { ...base, segmentCount: knownCount }
      : base;
  }

  // Incoming is newer or same-timestamp. Check whether incoming is a slim projected list/SSE
  // snapshot that only carries the active segment summary.
  if (isProjectedRoomSnapshot(existing, incoming, sameTimestamp)) {
    // If server explicitly reports fewer total segments than we cached (e.g. room reset/rewind),
    // do not resurrect dropped history segments.
    const serverShrankCount =
      typeof incoming.segmentCount === "number" &&
      incoming.segmentCount < existingSegs.length &&
      incoming.segmentCount <= incomingSegs.length;

    if (!serverShrankCount) {
      const incomingById = new Map<string, SegmentSnapshotLike>();
      for (const seg of incomingSegs) {
        incomingById.set(seg.segmentId, seg);
      }

      const seen = new Set<string>();
      const mergedSegments: SegmentSnapshotLike[] = existingSegs.map((prevSeg) => {
        seen.add(prevSeg.segmentId);
        const nextSeg = incomingById.get(prevSeg.segmentId);
        return nextSeg ? mergeSegmentFields(prevSeg, nextSeg) : prevSeg;
      });
      for (const nextSeg of incomingSegs) {
        if (!seen.has(nextSeg.segmentId)) {
          mergedSegments.push(nextSeg);
        }
      }

      const nextCount = Math.max(
        incoming.segmentCount ?? 0,
        existing.segmentCount ?? 0,
        mergedSegments.length,
      );
      return {
        ...base,
        segments: mergedSegments,
        segmentCount: nextCount,
      };
    }
  }

  // Even for single-segment rooms, merge matching segment fields so a projected summary never
  // strips already-fetched heavy detail fields (e.g. hotContextSnapshot) from the active segment.
  if (incomingSegs.length > 0 && existingSegs.length > 0) {
    const existingById = new Map<string, SegmentSnapshotLike>();
    for (const seg of existingSegs) {
      existingById.set(seg.segmentId, seg);
    }
    let enriched = false;
    const mergedSegments = incomingSegs.map((nextSeg) => {
      const prevSeg = existingById.get(nextSeg.segmentId);
      if (!prevSeg) return nextSeg;
      const combined = mergeSegmentFields(prevSeg, nextSeg);
      if (Object.keys(combined).length > Object.keys(nextSeg).length) {
        enriched = true;
      }
      return combined;
    });
    if (enriched) {
      return {
        ...base,
        segments: mergedSegments,
        ...(incoming.segmentCount !== undefined
          ? { segmentCount: Math.max(incoming.segmentCount, mergedSegments.length) }
          : {}),
      };
    }
  }

  return base;
}

/**
 * Merges an incoming room snapshot without allowing stale in-flight turn/SSE frames
 * (older `updatedAt`, outdated `pinned` flags while a pin toggle is in flight, or slim
 * list/SSE segment summaries) to revert newer user mutations or overwrite fuller segment history.
 */
export function mergeFreshRoomSnapshot<T extends RoomSnapshotLike>(
  existing: T | undefined,
  incoming: T,
  options?: { pendingPin?: boolean },
): T {
  const applyPendingPin = (base: T, fallbackPinnedAt?: string): T => {
    if (options?.pendingPin === undefined) return base;
    const pinned = options.pendingPin;
    return {
      ...base,
      pinned,
      pinnedAt: pinned ? base.pinnedAt || fallbackPinnedAt || new Date().toISOString() : undefined,
    };
  };

  if (!existing || existing.id !== incoming.id) {
    return applyPendingPin(incoming);
  }

  const existingMs = parseIsoMs(existing.updatedAt);
  const incomingMs = parseIsoMs(incoming.updatedAt);
  const base = existingMs > incomingMs ? existing : incoming;
  const withSegments = mergeRoomSegments(existing, incoming, base, existingMs === incomingMs);
  return applyPendingPin(withSegments, existing.pinnedAt);
}

/**
 * Reconciles a fresh server room list against current client state while preserving any
 * newer local timestamps, fuller segment histories, or in-flight optimistic pin toggles.
 */
export function mergeFreshRoomList<T extends RoomSnapshotLike>(
  incomingList: T[],
  prevList: T[],
  pendingPins?: Record<string, { pinned: boolean }>,
): T[] {
  const prevById = new Map<string, T>();
  for (const room of prevList) {
    prevById.set(room.id, room);
  }
  return incomingList.map((room) => {
    const pending = pendingPins?.[room.id];
    return mergeFreshRoomSnapshot(
      prevById.get(room.id),
      room,
      pending ? { pendingPin: pending.pinned } : undefined,
    );
  });
}
