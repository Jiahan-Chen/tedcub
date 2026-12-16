import { isManagerRoom, requestToggleManager } from "../utils/manager-registry";
import { createPortal } from "react-dom";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  EyeOff,
  Loader2,
  MessageSquareText,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  api,
  isHiddenChildSubRoom,
  isWorkflowSubRoom,
  type GlobalMessageSearchResult,
  type HealthInfo,
  type Persona,
  type VirtualRoom,
} from "../api";
import {
  formatCountdownCapsule,
  formatElapsedStopwatch,
  type RoomResourceActivity,
  type RoomWaitingScheduleSummary,
  useCountdownNowMs,
} from "../plugins/scheduler";
import { isAutoConjuredHostPersona, isEphemeralSquadPersona } from "../plugins/squad-board";
import { useAppPreferences } from "../preferences";
import { handleFramelessTopbarMouseDown } from "../shell-bridge";
import { formatBubbleTimestamp, formatSidebarListTime } from "../utils/chat-time";
import {
  computeScrollIntoContainerTop,
  PINNED_COLLAPSED_LIMIT,
  resolveSidebarRevealPlan,
  selectCollapsedPinnedRooms,
  sortSidebarRooms,
  type RoomActivityStatus,
} from "../utils/room-status";
import { GroupAvatarGrid, PersonaAvatar } from "./PersonaAvatar";
import { TedcubLogo } from "./TedcubLogo";

interface SidebarProps {
  rooms: VirtualRoom[];
  activeRoomId: string;
  typingRoomIds?: string[];
  roomStatusMap?: Record<string, RoomActivityStatus>;
  waitingScheduleByRoom?: Record<string, RoomWaitingScheduleSummary>;
  roomResourceActivityByRoom?: Record<string, RoomResourceActivity>;
  activeTurnStartedAtByRoom?: Record<string, number>;
  draftMode: boolean;
  health: HealthInfo | null;
  hasAppUpdate?: boolean;
  width?: number;
  hideRightBorder?: boolean;
  /** True only in mobile overlay drawer when the desktop ActivityRail is hidden */
  showBrandAndSettings?: boolean;
  roomsLoading?: boolean;
  slowLoading?: boolean;
  roomsLoadError?: string | null;
  retryingRooms?: boolean;
  onRetryLoadRooms?: () => void;
  onStartDraft: () => void;
  onSelectRoom: (roomId: string) => void;
  onSelectMessageHit?: (roomId: string, segmentId: string, messageId: string) => void;
  onTogglePin: (room: VirtualRoom) => void;
  onRequestDeleteRoom: (room: VirtualRoom) => void;
  onRequestBatchDeleteRooms?: (rooms: VirtualRoom[], onDone?: () => void) => void;
  onRequestBatchCreateGroup?: (
    rooms: VirtualRoom[],
    personas: Persona[],
    onDone?: () => void,
  ) => void;
  onOpenSettings: () => void;
}

function renderHighlightedSnippet(text: string, keywords: string[]): React.ReactNode {
  if (!text || keywords.length === 0) return text;
  const escaped = keywords
    .map((k) => k.trim())
    .filter(Boolean)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.length === 0) return text;
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  const parts = text.split(re);
  if (parts.length <= 1) return text;
  const lowerSet = new Set(keywords.map((k) => k.trim().toLowerCase()));
  return parts.map((part, i) =>
    lowerSet.has(part.toLowerCase()) ? (
      <mark
        key={i}
        className="rounded-xs bg-blue-100/90 px-0.5 font-medium text-blue-800"
      >
        {part}
      </mark>
    ) : (
      <React.Fragment key={i}>{part}</React.Fragment>
    ),
  );
}

function cleanSubtitle(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.includes("零广播原位续聊")) return "";
  if (trimmed.startsWith("由首轮对话初始化")) {
    return trimmed
      .replace(/^由首轮对话初始化[：:]\s*[「「"]?/, "")
      .replace(/[」」"]$/, "")
      .trim();
  }
  return trimmed;
}

const SidebarRoomItem = React.memo(function SidebarRoomItem({
  room,
  displayUpdatedAt,
  active,
  activityStatus = "idle",
  waitingCountdown = "",
  waitingTitle = "",
  multiSelectMode = false,
  selected = false,
  onSelect,
  onToggleSelect,
  onContextMenu,
  onTogglePin,
  onDelete,
}: {
  room: VirtualRoom;
  displayUpdatedAt?: string;
  active: boolean;
  activityStatus?: RoomActivityStatus;
  waitingCountdown?: string;
  waitingTitle?: string;
  multiSelectMode?: boolean;
  selected?: boolean;
  onSelect: () => void;
  onToggleSelect?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  onTogglePin: () => void;
  onDelete: () => void;
}) {
  const { language, t } = useAppPreferences();
  const isGroup = room.kind === "group" || room.personas.length > 1;
  const primaryPersona = room.personas[0];
  const isUnknownPersona = !isGroup && primaryPersona?.profileInitialized === false;

  const subtitle =
    room.lastMessagePreview?.trim() ||
    (isGroup
      ? room.personas.map((p) => p.name).join("、")
      : isUnknownPersona
        ? t("sidebar.newConversation")
        : cleanSubtitle(room.latestTopicSummary));

  return (
    <div
      data-room-id={room.id}
      onClick={() => {
        if (multiSelectMode) {
          onToggleSelect?.();
        } else {
          onSelect();
        }
      }}
      onContextMenu={onContextMenu}
      className={`group relative flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2 transition select-none ${
        multiSelectMode && selected
          ? "bg-slate-900/[0.06] text-slate-900"
          : !multiSelectMode && active
            ? "tedcub-sidebar-item-active text-slate-900"
            : "text-slate-700 hover:bg-black/[0.04]"
      }`}
    >
      {multiSelectMode && (
        <span
          aria-checked={selected}
          role="checkbox"
          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition ${
            selected
              ? "border-slate-900 bg-slate-900 text-white"
              : "border-slate-300 bg-white text-transparent"
          }`}
        >
          <Check className="h-2.5 w-2.5 stroke-[3]" />
        </span>
      )}
      {/* Avatar */}
      <div className="relative shrink-0">
        {isGroup ? (
          <GroupAvatarGrid personas={room.personas} fallbackIcon={room.icon} className="h-9 w-9 rounded-xl" />
        ) : (
          <PersonaAvatar
            avatar={primaryPersona?.avatar || room.icon}
            name={room.name}
            unknown={isUnknownPersona}
            className="h-9 w-9 rounded-xl"
            emojiClassName="text-lg"
          />
        )}
      </div>

      {/* Title + Time + Subtitle */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1">
            <span className="truncate text-[13.5px] font-medium text-slate-900">
              {room.name}
            </span>
            {isGroup && (
              <span className="shrink-0 text-[10.5px] text-slate-400">
                ({room.personas.length})
              </span>
            )}
          </div>
          <span className="shrink-0 text-[10.5px] text-slate-400 group-hover:hidden group-focus-within:hidden">
            {formatSidebarListTime(displayUpdatedAt || room.updatedAt, language)}
          </span>
        </div>
        {activityStatus === "typing" ? (
          <div
            className="flex min-w-0 items-center text-[11.5px] font-medium text-emerald-600"
            aria-label={`${t("sidebar.statusTyping")}...`}
          >
            <span className="truncate">{t("sidebar.statusTyping")}</span>
            <span
              className="sidebar-typing-dots ml-[3px] inline-flex shrink-0 items-center gap-[2.5px] pt-[1px]"
              aria-hidden="true"
            >
              <span />
              <span />
              <span />
            </span>
          </div>
        ) : activityStatus === "awaiting_reply" ? (
          <div
            className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-orange-600"
            aria-label={t("sidebar.statusAwaitingReply")}
          >
            <span className="truncate">{t("sidebar.statusAwaitingReply")}</span>
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange-500 shadow-[0_0_0_2px_rgba(249,115,22,0.16)]"
              aria-hidden="true"
            />
          </div>
        ) : activityStatus === "waiting_approval" ? (
          <div
            className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-orange-600"
            aria-label={t("sidebar.statusWaitingApproval")}
          >
            <span className="truncate">{t("sidebar.statusWaitingApproval")}</span>
            <span
              className="sidebar-status-dot-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-orange-500 shadow-[0_0_0_2px_rgba(249,115,22,0.2)]"
              aria-hidden="true"
            />
          </div>
        ) : activityStatus === "background_running" ? (
          <div
            title={waitingTitle || undefined}
            className="flex min-w-0 items-center justify-between gap-1.5 text-[11.5px] font-medium text-teal-600"
            aria-label={
              waitingCountdown
                ? `${t("sidebar.statusBackgroundRunning")} ${waitingCountdown}`
                : t("sidebar.statusBackgroundRunning")
            }
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="truncate">{t("sidebar.statusBackgroundRunning")}</span>
              <span
                className="sidebar-status-dot-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-teal-500 shadow-[0_0_0_2px_rgba(20,184,166,0.2)]"
                aria-hidden="true"
              />
            </span>
            {waitingCountdown && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-teal-50 px-1.5 py-[1px] font-mono text-[10px] font-semibold leading-tight tabular-nums text-teal-700 ring-1 ring-teal-200/80">
                {waitingCountdown}
              </span>
            )}
          </div>
        ) : activityStatus === "resource_queued" ? (
          <div
            title={waitingTitle || undefined}
            className="flex min-w-0 items-center justify-between gap-1.5 text-[11.5px] font-medium text-amber-600"
            aria-label={
              waitingCountdown
                ? `${t("sidebar.statusResourceQueued")} ${waitingCountdown}`
                : t("sidebar.statusResourceQueued")
            }
          >
            <span className="inline-flex min-w-0 items-center">
              <span className="truncate">{t("sidebar.statusResourceQueued")}</span>
              <span
                className="sidebar-typing-dots ml-[3px] inline-flex shrink-0 items-center gap-[2.5px] pt-[1px]"
                aria-hidden="true"
              >
                <span />
                <span />
                <span />
              </span>
            </span>
            {waitingCountdown && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-amber-50 px-1.5 py-[1px] font-mono text-[10px] font-semibold leading-tight tabular-nums text-amber-700 ring-1 ring-amber-200/80">
                {waitingCountdown}
              </span>
            )}
          </div>
        ) : activityStatus === "waiting_schedule" ? (
          <div
            title={waitingTitle || undefined}
            className="flex min-w-0 items-center justify-between gap-1.5 text-[11.5px] font-medium text-amber-600"
            aria-label={
              waitingCountdown
                ? `${t("sidebar.statusWaitingSchedule")}... ${waitingCountdown}`
                : `${t("sidebar.statusWaitingSchedule")}...`
            }
          >
            <span className="inline-flex min-w-0 items-center">
              <span className="truncate">{t("sidebar.statusWaitingSchedule")}</span>
              <span
                className="sidebar-typing-dots ml-[3px] inline-flex shrink-0 items-center gap-[2.5px] pt-[1px]"
                aria-hidden="true"
              >
                <span />
                <span />
                <span />
              </span>
            </span>
            {waitingCountdown && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-amber-50 px-1.5 py-[1px] font-mono text-[10px] font-semibold leading-tight tabular-nums text-amber-700 ring-1 ring-amber-200/80">
                {waitingCountdown}
              </span>
            )}
          </div>
        ) : activityStatus === "error" ? (
          <div
            className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-rose-600"
            aria-label={t("sidebar.statusError")}
          >
            <span className="truncate">{t("sidebar.statusError")}</span>
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500 shadow-[0_0_0_2px_rgba(244,63,94,0.16)]"
              aria-hidden="true"
            />
          </div>
        ) : (
          <div className="truncate text-[11.5px] text-slate-500">
            {subtitle || t("sidebar.noMessages")}
          </div>
        )}
      </div>

      {/* Direct hover actions: Pin (left) + Delete (rightmost) */}
      {!multiSelectMode && (
        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onTogglePin();
            }}
            title={room.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
            aria-label={room.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
            className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-lg transition ${
              room.pinned
                ? "text-amber-600 hover:bg-amber-100/80 hover:text-amber-700"
                : "text-slate-400 hover:bg-slate-200/80 hover:text-slate-700"
            }`}
          >
            {room.pinned ? (
              <PinOff className="h-3.5 w-3.5" />
            ) : (
              <Pin className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            title={t("sidebar.delete")}
            aria-label={t("sidebar.delete")}
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-200/80 hover:text-slate-700"
          >
            <EyeOff className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
});

const SIDEBAR_PAGE_SIZE = 50;
const SEARCH_ROOMS_PREVIEW_LIMIT = 5;
const PINNED_COLLAPSED_STORAGE_KEY = "tedcub_sidebar_pinned_collapsed_v1";

function loadPinnedCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PINNED_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export const Sidebar = React.memo(function Sidebar({
  rooms,
  activeRoomId,
  typingRoomIds = [],
  roomStatusMap,
  waitingScheduleByRoom,
  roomResourceActivityByRoom,
  activeTurnStartedAtByRoom,
  draftMode,
  health,
  hasAppUpdate = false,
  width,
  hideRightBorder = false,
  showBrandAndSettings = false,
  roomsLoading = false,
  slowLoading = false,
  roomsLoadError = null,
  retryingRooms = false,
  onRetryLoadRooms,
  onStartDraft,
  onSelectRoom,
  onSelectMessageHit,
  onTogglePin,
  onRequestDeleteRoom,
  onRequestBatchDeleteRooms,
  onRequestBatchCreateGroup,
  onOpenSettings,
}: SidebarProps) {
  const { language, t } = useAppPreferences();
  const [filterText, setFilterText] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(SIDEBAR_PAGE_SIZE);
  const [pinnedCollapsed, setPinnedCollapsed] = useState<boolean>(loadPinnedCollapsed);
  const [showAllSearchRooms, setShowAllSearchRooms] = useState(false);
  const [msgSearchLoading, setMsgSearchLoading] = useState(false);
  const [msgSearchResult, setMsgSearchResult] = useState<GlobalMessageSearchResult | null>(null);
  const [expandedHitRoomIds, setExpandedHitRoomIds] = useState<Record<string, boolean>>({});
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedRoomIds, setSelectedRoomIds] = useState<Set<string>>(() => new Set());
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    room: VirtualRoom;
  } | null>(null);
  const searchSeqRef = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastSelectionKeyRef = useRef<string>("");
  const pendingRevealRoomIdRef = useRef<string | null>(null);
  const typingRoomSet = useMemo(() => new Set(typingRoomIds), [typingRoomIds]);
  const hasWaitingSchedules = Boolean(
    (waitingScheduleByRoom && Object.keys(waitingScheduleByRoom).length > 0) ||
      (roomResourceActivityByRoom && Object.keys(roomResourceActivityByRoom).length > 0),
  );
  const countdownNowMs = useCountdownNowMs(hasWaitingSchedules);

  const exitMultiSelect = () => {
    setMultiSelectMode(false);
    setSelectedRoomIds(new Set());
  };

  const toggleSelectRoom = (roomId: string) => {
    setSelectedRoomIds((prev) => {
      const next = new Set(prev);
      if (next.has(roomId)) next.delete(roomId);
      else next.add(roomId);
      return next;
    });
  };

  const handleRoomContextMenu = (e: React.MouseEvent, room: VirtualRoom) => {
    e.preventDefault();
    e.stopPropagation();
    const menuW = 160;
    const menuH = 136;
    const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
    const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), room });
  };

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!multiSelectMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMultiSelectMode(false);
        setSelectedRoomIds(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [multiSelectMode]);

  useEffect(() => {
    if (!multiSelectMode) return;
    const aliveIds = new Set(rooms.map((r) => r.id));
    setSelectedRoomIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (aliveIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [rooms, multiSelectMode]);

  const trimmedQuery = filterText.trim();
  const isSearching = trimmedQuery.length > 0;

  useEffect(() => {
    setVisibleLimit(SIDEBAR_PAGE_SIZE);
    setShowAllSearchRooms(false);
    setExpandedHitRoomIds({});
  }, [trimmedQuery]);

  // Debounced cross-room SQLite message + date search (WeChat-style "聊天记录" section)
  useEffect(() => {
    if (!trimmedQuery) {
      searchSeqRef.current += 1;
      setMsgSearchLoading(false);
      setMsgSearchResult(null);
      return;
    }
    const seq = ++searchSeqRef.current;
    setMsgSearchLoading(true);
    const timer = window.setTimeout(() => {
      api
        .searchGlobalMessages(trimmedQuery, { limitRooms: 20, maxHitsPerRoom: 8 })
        .then((res) => {
          if (searchSeqRef.current !== seq) return;
          setMsgSearchResult(res);
        })
        .catch(() => {
          if (searchSeqRef.current !== seq) return;
          setMsgSearchResult(null);
        })
        .finally(() => {
          if (searchSeqRef.current === seq) {
            setMsgSearchLoading(false);
          }
        });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery]);

  const mainRooms = useMemo(() => {
    const activeParentIds = new Set(rooms.filter((r) => !r.archived).map((r) => r.id));
    const activeGroups = rooms.filter((r) => r.kind === "group" && !r.archived);
    const activeGroupMemberIds = new Set<string>();
    for (const g of activeGroups) {
      for (const p of g.personas) {
        activeGroupMemberIds.add(p.id);
      }
    }
    const filtered = rooms.filter((r) => {
      if (r.archived) return false;
      if (isWorkflowSubRoom(r) || isHiddenChildSubRoom(r, activeParentIds)) {
        return false;
      }
      // Keep temporary group-spawned roles (delegates & auto-conjured hosts) strictly out of
      // the outer message sidebar until the user explicitly adds them to Contacts (`inContacts`).
      if (r.kind === "direct") {
        const primary =
          r.personas.find((p) => p.id === r.primaryPersonaId) || r.personas[0];
        const isBackgroundGroupRole =
          Boolean(primary) &&
          (isEphemeralSquadPersona(primary!) || isAutoConjuredHostPersona(primary!));
        if (isBackgroundGroupRole && primary!.inContacts !== true) {
          if (activeGroupMemberIds.has(primary!.id) || !r.userInitiatedDirect) {
            return false;
          }
        }
      }
      return true;
    });
    return sortSidebarRooms(filtered, {
      roomStatusMap,
      typingRoomSet,
      activeStartedAtByRoom: activeTurnStartedAtByRoom,
    });
  }, [rooms, roomStatusMap, typingRoomSet, activeTurnStartedAtByRoom]);

  const roomById = useMemo(() => {
    const map = new Map<string, VirtualRoom>();
    for (const r of rooms) map.set(r.id, r);
    return map;
  }, [rooms]);

  const visibleRooms = useMemo(() => {
    if (!trimmedQuery) return mainRooms;
    const q = trimmedQuery.toLowerCase();
    return mainRooms.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        (r.latestTopicSummary || "").toLowerCase().includes(q) ||
        (r.lastMessagePreview || "").toLowerCase().includes(q) ||
        (r.runState?.goal || "").toLowerCase().includes(q) ||
        r.personas.some(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            (p.role || "").toLowerCase().includes(q) ||
            (p.bio || "").toLowerCase().includes(q),
        ),
    );
  }, [mainRooms, trimmedQuery]);

  const togglePinnedCollapsed = () => {
    setPinnedCollapsed((prev) => {
      const next = !prev;
      if (typeof window !== "undefined") {
        try {
          if (next) window.localStorage.setItem(PINNED_COLLAPSED_STORAGE_KEY, "1");
          else window.localStorage.removeItem(PINNED_COLLAPSED_STORAGE_KEY);
        } catch {
          // Ignore storage quota / privacy mode errors
        }
      }
      return next;
    });
  };

  const pinnedRooms = useMemo(
    () => (isSearching ? [] : visibleRooms.filter((r) => Boolean(r.pinned))),
    [isSearching, visibleRooms],
  );
  const unpinnedRooms = useMemo(
    () => (isSearching ? visibleRooms : visibleRooms.filter((r) => !r.pinned)),
    [isSearching, visibleRooms],
  );

  const isPinnedCollapsible = pinnedRooms.length > PINNED_COLLAPSED_LIMIT;
  const effectivePinnedCollapsed = isPinnedCollapsible && pinnedCollapsed;

  const displayedPinnedRooms = useMemo(() => {
    if (!effectivePinnedCollapsed) return pinnedRooms;
    return selectCollapsedPinnedRooms(pinnedRooms, {
      activeRoomId: draftMode ? undefined : activeRoomId,
      roomStatusMap,
      typingRoomSet,
      limit: PINNED_COLLAPSED_LIMIT,
    });
  }, [effectivePinnedCollapsed, pinnedRooms, draftMode, activeRoomId, roomStatusMap, typingRoomSet]);

  const hiddenPinnedCount = Math.max(0, pinnedRooms.length - displayedPinnedRooms.length);

  const renderSidebarRoom = (room: VirtualRoom) => {
    const activityStatus: RoomActivityStatus =
      roomStatusMap?.[room.id] ?? (typingRoomSet.has(room.id) ? "typing" : "idle");
    const resAct = roomResourceActivityByRoom?.[room.id];
    const waitingInfo =
      activityStatus === "waiting_schedule" ? waitingScheduleByRoom?.[room.id] : undefined;
    let waitingCountdown = "";
    let waitingTitle = "";
    if (activityStatus === "background_running" && resAct?.kind === "background_running") {
      const elapsed =
        resAct.startedAtMs !== undefined
          ? formatElapsedStopwatch(resAct.startedAtMs, countdownNowMs)
          : resAct.nextRunAtMs !== undefined
            ? formatCountdownCapsule(resAct.nextRunAtMs, countdownNowMs, language === "en")
            : "";
      waitingCountdown = elapsed;
      const checkEta =
        resAct.nextRunAtMs !== undefined
          ? formatCountdownCapsule(resAct.nextRunAtMs, countdownNowMs, language === "en")
          : "";
      waitingTitle =
        language === "en"
          ? `${resAct.title}${resAct.pid ? ` (PID ${resAct.pid})` : ""}${elapsed ? ` · Elapsed ${elapsed}` : ""}${checkEta ? ` · Next check ${checkEta}` : ""}`
          : `${resAct.title}${resAct.pid ? ` (PID ${resAct.pid})` : ""}${elapsed ? ` · 已运行 ${elapsed}` : ""}${checkEta ? ` · ${checkEta} 后复查` : ""}`;
    } else if (activityStatus === "resource_queued" && resAct?.kind === "resource_queued") {
      const posPrefix = resAct.queuePosition ? `#${resAct.queuePosition} ` : "";
      const timerPart =
        resAct.nextRunAtMs !== undefined
          ? formatCountdownCapsule(resAct.nextRunAtMs, countdownNowMs, language === "en")
          : resAct.startedAtMs !== undefined
            ? formatElapsedStopwatch(resAct.startedAtMs, countdownNowMs)
            : "";
      waitingCountdown = `${posPrefix}${timerPart}`.trim();
      const blockerText = resAct.blockerNames?.length ? resAct.blockerNames.join("、") : "";
      waitingTitle =
        language === "en"
          ? `Queued #${resAct.queuePosition ?? 1} for ${resAct.resourceKind ?? "compute"} slot${blockerText ? ` (waiting for ${blockerText})` : ""}`
          : `算力排队 #${resAct.queuePosition ?? 1}${blockerText ? `（等待 ${blockerText} 释放槽位）` : ""} · 空闲即秒醒`;
    } else if (waitingInfo) {
      waitingCountdown = formatCountdownCapsule(
        waitingInfo.nextRunAtMs,
        countdownNowMs,
        language === "en",
      );
      waitingTitle = waitingInfo.title || "";
    }
    const activeTs = activeTurnStartedAtByRoom?.[room.id] ?? 0;
    const roomUpdatedMs = Date.parse(room.updatedAt || "") || 0;
    const displayUpdatedAt =
      activeTs > roomUpdatedMs ? new Date(activeTs).toISOString() : room.updatedAt;
    return (
      <SidebarRoomItem
        key={room.id}
        room={room}
        displayUpdatedAt={displayUpdatedAt}
        active={!draftMode && room.id === activeRoomId}
        activityStatus={activityStatus}
        waitingCountdown={waitingCountdown}
        waitingTitle={waitingTitle}
        multiSelectMode={multiSelectMode}
        selected={selectedRoomIds.has(room.id)}
        onSelect={() => onSelectRoom(room.id)}
        onToggleSelect={() => toggleSelectRoom(room.id)}
        onContextMenu={(e) => handleRoomContextMenu(e, room)}
        onTogglePin={() => onTogglePin(room)}
        onDelete={() => onRequestDeleteRoom(room)}
      />
    );
  };

  const renderedRooms = useMemo(
    () =>
      isSearching
        ? showAllSearchRooms
          ? visibleRooms
          : visibleRooms.slice(0, SEARCH_ROOMS_PREVIEW_LIMIT)
        : unpinnedRooms.slice(0, visibleLimit),
    [visibleRooms, unpinnedRooms, visibleLimit, isSearching, showAllSearchRooms],
  );
  const remainingRoomsCount = Math.max(
    0,
    (isSearching ? visibleRooms.length : unpinnedRooms.length) - renderedRooms.length,
  );

  const selectedRooms = useMemo(() => {
    if (!multiSelectMode || selectedRoomIds.size === 0) return [];
    return visibleRooms.filter((r) => selectedRoomIds.has(r.id));
  }, [multiSelectMode, selectedRoomIds, visibleRooms]);

  const selectedGroupPersonas = useMemo(() => {
    if (selectedRooms.length === 0) return [];
    const seen = new Set<string>();
    const result: Persona[] = [];
    for (const room of selectedRooms) {
      const candidates =
        room.kind === "group"
          ? room.personas.filter(
              (p) => !isEphemeralSquadPersona(p) && !isAutoConjuredHostPersona(p),
            )
          : room.personas;
      const list = candidates.length > 0 ? candidates : room.personas;
      for (const p of list) {
        if (!p?.id || seen.has(p.id)) continue;
        seen.add(p.id);
        result.push(p);
      }
    }
    return result;
  }, [selectedRooms]);

  const selectionKey = !draftMode && activeRoomId ? activeRoomId : "";

  useEffect(() => {
    if (lastSelectionKeyRef.current !== selectionKey) {
      lastSelectionKeyRef.current = selectionKey;
      pendingRevealRoomIdRef.current = selectionKey || null;
    }
  }, [selectionKey]);

  const pinnedRoomIds = useMemo(() => pinnedRooms.map((r) => r.id), [pinnedRooms]);
  const unpinnedRoomIds = useMemo(() => unpinnedRooms.map((r) => r.id), [unpinnedRooms]);

  // Ensure externally jumped rooms (e.g. clicking Chats rail icon to jump to next unread) are visible & scrolled in view
  // ONLY when activeRoomId changes (or leaves draftMode), never on background room/status refreshes or "Show more".
  useEffect(() => {
    const plan = resolveSidebarRevealPlan({
      pendingRoomId: pendingRevealRoomIdRef.current,
      activeRoomId,
      draftMode,
      totalMainRooms: mainRooms.length,
      pinnedRoomIds,
      unpinnedRoomIds,
      visibleLimit,
      pageSize: SIDEBAR_PAGE_SIZE,
    });
    if (plan.action === "noop") return;
    if (plan.action === "clear") {
      pendingRevealRoomIdRef.current = null;
      return;
    }
    if (plan.action === "expand") {
      setVisibleLimit(plan.nextVisibleLimit);
      return;
    }

    const targetRoomId = plan.roomId;
    const raf = requestAnimationFrame(() => {
      pendingRevealRoomIdRef.current = null;
      const listEl = listRef.current;
      if (!listEl || listEl.clientHeight <= 0) return;
      const rowEl = listEl.querySelector<HTMLElement>(
        `[data-room-id="${CSS.escape(targetRoomId)}"]`,
      );
      if (!rowEl) return;
      const listRect = listEl.getBoundingClientRect();
      const rowRect = rowEl.getBoundingClientRect();
      const nextTop = computeScrollIntoContainerTop({
        scrollTop: listEl.scrollTop,
        containerTop: listRect.top,
        containerBottom: listRect.bottom,
        itemTop: rowRect.top,
        itemBottom: rowRect.bottom,
      });
      if (nextTop !== null) {
        listEl.scrollTop = nextTop;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [
    activeRoomId,
    draftMode,
    mainRooms.length,
    pinnedRoomIds,
    unpinnedRoomIds,
    visibleLimit,
  ]);

  const isLive = Boolean(health?.llm.mode && health.llm.mode !== "demo");
  const hasPinnedSection = !isSearching && pinnedRooms.length > 0;

  return (
    <aside
      style={width ? { width: `${width}px` } : undefined}
      className={`tedcub-card-sidebar flex h-full shrink-0 flex-col ${
        width ? "" : "w-[256px]"
      } ${hideRightBorder ? "" : "border-r border-slate-900/[0.06]"}`}
    >
      {/* WeChat-aligned 52px Top Row: Search + New Chat `+` (No redundant collapse button) */}
      {showBrandAndSettings ? (
        <div
          onMouseDown={handleFramelessTopbarMouseDown}
          className={`flex h-[52px] shrink-0 select-none items-center justify-between gap-1.5 px-3 ${
            hasPinnedSection ? "tedcub-pinned-section" : ""
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <TedcubLogo className="h-5 w-5 shrink-0 rounded-md ring-1 ring-slate-900/10" title="Tedcub" />
            <span className="truncate text-[13.5px] font-semibold tracking-tight text-slate-800">
              Tedcub
            </span>
          </div>
          <button
            type="button"
            onClick={onStartDraft}
            title={t("sidebar.newChat")}
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition ${
              draftMode
                ? "bg-slate-900 text-white shadow-xs"
                : "bg-white/75 text-slate-600 shadow-2xs ring-1 ring-slate-900/[0.07] hover:bg-slate-900 hover:text-white"
            }`}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <div
          onMouseDown={handleFramelessTopbarMouseDown}
          className={`flex h-[52px] shrink-0 select-none items-center gap-2 px-3 ${
            hasPinnedSection ? "tedcub-pinned-section" : ""
          }`}
        >
          <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg bg-white px-2.5 text-xs ring-1 ring-slate-900/[0.07] focus-within:ring-slate-400">
            <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filterText) {
                  e.stopPropagation();
                  setFilterText("");
                }
              }}
              placeholder={t("sidebar.searchPlaceholder")}
              className="w-full bg-transparent text-slate-700 outline-none placeholder:text-slate-400"
            />
            {filterText && (
              <button
                type="button"
                onClick={() => setFilterText("")}
                aria-label={language === "en" ? "Clear search" : "清空搜索"}
                className="shrink-0 rounded p-0.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onStartDraft}
            title={t("sidebar.newChat")}
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition ${
              draftMode
                ? "bg-slate-900 text-white shadow-xs"
                : "bg-white text-slate-600 ring-1 ring-slate-900/[0.07] hover:bg-slate-900 hover:text-white"
            }`}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Mobile Search Bar */}
      {showBrandAndSettings && mainRooms.length > 3 && (
        <div className={`shrink-0 px-3 pb-2 ${hasPinnedSection ? "tedcub-pinned-section" : ""}`}>
          <div className="flex items-center gap-1.5 rounded-lg bg-white/80 px-2.5 py-1.5 text-xs ring-1 ring-slate-200/70 focus-within:ring-slate-400">
            <Search className="h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filterText) {
                  e.stopPropagation();
                  setFilterText("");
                }
              }}
              placeholder={t("sidebar.searchPlaceholder")}
              className="w-full bg-transparent text-slate-700 outline-none placeholder:text-slate-400"
            />
            {filterText && (
              <button
                type="button"
                onClick={() => setFilterText("")}
                aria-label={language === "en" ? "Clear search" : "清空搜索"}
                className="shrink-0 rounded p-0.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Clean Chat List OR WeChat-style Dual-Section Search Results (Conversations + Message History) */}
      <div
        ref={listRef}
        data-sidebar-list="true"
        style={{ overflowAnchor: "none" }}
        className={`flex-1 overflow-y-auto overflow-x-hidden px-2.5 pb-3 ${
          hasPinnedSection ? "pt-0" : "pt-0.5"
        }`}
      >
        {!isSearching ? (
          <div className="min-h-[calc(100%+1px)]">
            {pinnedRooms.length > 0 && (
              <div
                data-sidebar-pinned-section="true"
                className="tedcub-pinned-section -mx-2.5 mb-1.5 px-2.5 pt-0.5 pb-1.5"
              >
                <div className="space-y-0.5">{displayedPinnedRooms.map(renderSidebarRoom)}</div>

                {isPinnedCollapsible ? (
                  <button
                    type="button"
                    data-sidebar-pinned-toggle="true"
                    aria-expanded={!effectivePinnedCollapsed}
                    title={
                      effectivePinnedCollapsed
                        ? t("sidebar.pinnedExpandTitle")
                        : t("sidebar.pinnedCollapseTitle")
                    }
                    onClick={togglePinnedCollapsed}
                    className="tedcub-pinned-divider tedcub-pinned-divider--interactive group/pin-toggle mt-1.5 flex w-full cursor-pointer items-center gap-2 px-1 py-0.5 text-[10.5px] transition select-none"
                  >
                    <span className="tedcub-pinned-divider-line h-px flex-1" aria-hidden="true" />
                    <span className="tedcub-pinned-divider-label inline-flex min-w-0 shrink-0 items-center gap-1 rounded-full px-2 py-0.5 transition">
                      <span className="truncate">
                        {effectivePinnedCollapsed
                          ? language === "en"
                            ? `${t("sidebar.pinnedAbove")} · +${hiddenPinnedCount}`
                            : `${t("sidebar.pinnedAbove")} · 展开 (+${hiddenPinnedCount})`
                          : t("sidebar.pinnedAbove")}
                      </span>
                      {effectivePinnedCollapsed ? (
                        <ChevronDown className="h-3 w-3 shrink-0 opacity-75 transition-transform group-hover/pin-toggle:translate-y-[0.5px]" />
                      ) : (
                        <ChevronUp className="h-3 w-3 shrink-0 opacity-75 transition-transform group-hover/pin-toggle:-translate-y-[0.5px]" />
                      )}
                    </span>
                    <span className="tedcub-pinned-divider-line h-px flex-1" aria-hidden="true" />
                  </button>
                ) : (
                  <div
                    data-sidebar-pinned-divider="true"
                    className="tedcub-pinned-divider mt-1.5 flex w-full items-center gap-2 px-1 py-0.5 text-[10.5px] select-none"
                  >
                    <span className="tedcub-pinned-divider-line h-px flex-1" aria-hidden="true" />
                    <span className="tedcub-pinned-divider-label shrink-0 px-1.5">
                      {t("sidebar.pinnedAbove")}
                    </span>
                    <span className="tedcub-pinned-divider-line h-px flex-1" aria-hidden="true" />
                  </div>
                )}
              </div>
            )}

            <div className="space-y-0.5">
              {renderedRooms.map(renderSidebarRoom)}
              {remainingRoomsCount > 0 && (
                <button
                  type="button"
                  onClick={() => setVisibleLimit((prev) => prev + SIDEBAR_PAGE_SIZE)}
                  className="mt-1.5 w-full rounded-lg border border-slate-200/70 bg-white/60 py-1.5 text-[11.5px] font-medium text-slate-500 transition hover:bg-white hover:text-slate-800"
                >
                  {t("sidebar.showMore")} (+{Math.min(SIDEBAR_PAGE_SIZE, remainingRoomsCount)})
                </button>
              )}
              {visibleRooms.length === 0 &&
                (roomsLoading ? (
                  <div
                    role="status"
                    aria-live="polite"
                    className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs text-slate-500"
                  >
                    <Loader2 className="h-4 w-4 animate-spin text-slate-400" aria-hidden="true" />
                    <span>{t("sidebar.loadingRooms")}</span>
                    {slowLoading && (
                      <span className="text-[11px] leading-relaxed text-amber-600">
                        {t("sidebar.slowNetworkHint")}
                      </span>
                    )}
                  </div>
                ) : roomsLoadError ? (
                  <div
                    role="alert"
                    className="mx-2 my-6 flex flex-col items-center gap-2 rounded-xl border border-rose-200/80 bg-rose-50/60 px-3.5 py-4 text-center"
                  >
                    <AlertTriangle className="h-4 w-4 text-rose-500" aria-hidden="true" />
                    <div className="text-xs font-medium text-slate-800">
                      {t("sidebar.loadFailedTitle")}
                    </div>
                    <p className="text-[11px] leading-relaxed text-slate-500">
                      {t("sidebar.loadFailedHint")}
                    </p>
                    {onRetryLoadRooms && (
                      <button
                        type="button"
                        disabled={retryingRooms}
                        onClick={onRetryLoadRooms}
                        className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-[11.5px] font-medium text-white transition hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${retryingRooms ? "animate-spin" : ""}`}
                          aria-hidden="true"
                        />
                        <span>
                          {retryingRooms ? t("sidebar.retryingLoad") : t("sidebar.retryLoad")}
                        </span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="px-3 py-10 text-center text-xs text-slate-400">
                    {t("sidebar.emptyHint")}
                  </div>
                ))}
            </div>
          </div>
        ) : (
          <div className="min-h-[calc(100%+1px)] space-y-3 pt-0.5">
            {/* Section 1: Matching Conversations & Groups */}
            {visibleRooms.length > 0 && (
              <section>
                <div className="mb-1 flex items-center justify-between px-2 text-[10.5px] font-medium text-slate-400">
                  <span>
                    {language === "en" ? "Chats & Groups" : "会话与群聊"} ({visibleRooms.length})
                  </span>
                </div>
                <div className="space-y-0.5">
                  {renderedRooms.map(renderSidebarRoom)}
                  {remainingRoomsCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAllSearchRooms(true)}
                      className="mt-1 w-full rounded-lg border border-slate-200/70 bg-white/60 py-1 text-[11px] font-medium text-slate-500 transition hover:bg-white hover:text-slate-800"
                    >
                      {language === "en"
                        ? `Show ${remainingRoomsCount} more chats`
                        : `展开更多会话（还有 ${remainingRoomsCount} 个）`}
                    </button>
                  )}
                </div>
              </section>
            )}

            {/* Section 2: Full-History Message Matches (SQLite Keyword + Natural Date Search) */}
            <section>
              <div className="mb-1 flex items-center justify-between gap-1.5 px-2 text-[10.5px] font-medium text-slate-400">
                <span className="inline-flex items-center gap-1">
                  <MessageSquareText className="h-3 w-3" />
                  <span>
                    {language === "en" ? "Chat History" : "聊天记录"}
                    {msgSearchResult && msgSearchResult.totalHits > 0
                      ? ` (${msgSearchResult.totalHits})`
                      : ""}
                  </span>
                </span>
                {msgSearchResult?.parsed.dateLabel && (
                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-600">
                    <Calendar className="h-2.5 w-2.5" />
                    {msgSearchResult.parsed.dateLabel}
                  </span>
                )}
              </div>

              {msgSearchLoading ? (
                <div className="flex items-center justify-center gap-1.5 px-2 py-4 text-[11.5px] text-slate-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{language === "en" ? "Searching chat history…" : "正在检索聊天记录…"}</span>
                </div>
              ) : msgSearchResult && msgSearchResult.groups.length > 0 ? (
                <div className="space-y-1">
                  {msgSearchResult.groups.map((group) => {
                    const room = roomById.get(group.roomId);
                    const isGroupRoom =
                      group.roomKind === "group" || (room ? room.personas.length > 1 : false);
                    const primaryPersona = room?.personas[0];
                    const isExpanded = Boolean(expandedHitRoomIds[group.roomId]);
                    const hasMultiHits = group.totalHits > 1;
                    const latest = group.latestHit;
                    const speakerLabel =
                      latest.role === "user"
                        ? t("common.me")
                        : latest.personaName?.split(" · ")[0] || "";

                    const jumpToHit = (hit: typeof latest) => {
                      if (onSelectMessageHit) {
                        onSelectMessageHit(hit.roomId, hit.segmentId, hit.messageId);
                      } else {
                        onSelectRoom(hit.roomId);
                      }
                    };

                    return (
                      <div
                        key={group.roomId}
                        className="overflow-hidden rounded-[10px] transition"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (hasMultiHits) {
                              setExpandedHitRoomIds((prev) => ({
                                ...prev,
                                [group.roomId]: !prev[group.roomId],
                              }));
                            } else {
                              jumpToHit(latest);
                            }
                          }}
                          className="flex w-full items-start gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition hover:bg-black/[0.04]"
                        >
                          <div className="mt-0.5 shrink-0">
                            {isGroupRoom ? (
                              <GroupAvatarGrid
                                personas={room?.personas || []}
                                fallbackIcon={room?.icon || "👥"}
                                className="h-8 w-8 rounded-[9px]"
                              />
                            ) : (
                              <PersonaAvatar
                                avatar={primaryPersona?.avatar || room?.icon}
                                name={group.roomName}
                                className="h-8 w-8 rounded-[9px]"
                                emojiClassName="text-base"
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="truncate text-[12.5px] font-medium text-slate-900">
                                {group.roomName}
                              </span>
                              <span className="shrink-0 text-[10px] text-slate-400">
                                {formatSidebarListTime(latest.createdAt, language)}
                              </span>
                            </div>
                            {hasMultiHits ? (
                              <div className="mt-0.5 flex items-center justify-between gap-1 text-[11px] text-slate-500">
                                <span className="truncate">
                                  {language === "en"
                                    ? `${group.totalHits} matching messages`
                                    : `${group.totalHits} 条相关聊天记录`}
                                </span>
                                {isExpanded ? (
                                  <ChevronDown className="h-3 w-3 shrink-0 text-slate-400" />
                                ) : (
                                  <ChevronRight className="h-3 w-3 shrink-0 text-slate-400" />
                                )}
                              </div>
                            ) : (
                              <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-slate-500">
                                {speakerLabel ? (
                                  <span className="text-slate-400">{speakerLabel}：</span>
                                ) : null}
                                {renderHighlightedSnippet(
                                  latest.snippet,
                                  msgSearchResult.parsed.keywords,
                                )}
                              </div>
                            )}
                          </div>
                        </button>

                        {/* Expanded per-message hits inside this room */}
                        {hasMultiHits && isExpanded && (
                          <div className="mb-1 ml-5 space-y-0.5 border-l border-slate-200/80 pl-2">
                            {group.hits.map((hit) => {
                              const hitSpeaker =
                                hit.role === "user"
                                  ? t("common.me")
                                  : hit.personaName?.split(" · ")[0] || "";
                              return (
                                <button
                                  key={hit.messageId}
                                  type="button"
                                  onClick={() => jumpToHit(hit)}
                                  className="block w-full rounded-lg px-2 py-1.5 text-left transition hover:bg-blue-50/70"
                                >
                                  <div className="flex items-center justify-between gap-1 text-[10px] text-slate-400">
                                    <span className="truncate font-medium text-slate-500">
                                      {hitSpeaker || group.roomName}
                                    </span>
                                    <span className="shrink-0">
                                      {formatBubbleTimestamp(hit.createdAt, language)}
                                    </span>
                                  </div>
                                  <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-slate-600">
                                    {renderHighlightedSnippet(
                                      hit.snippet,
                                      msgSearchResult.parsed.keywords,
                                    )}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : visibleRooms.length === 0 ? (
                <div className="px-3 py-8 text-center">
                  <div className="text-xs text-slate-400">
                    {language === "en"
                      ? "No matching chats or messages"
                      : "未找到相关会话或聊天记录"}
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400/80">
                    {language === "en"
                      ? "Try keywords or dates (e.g. yesterday, 2026-12-09)"
                      : "支持搜关键词、日期或组合（如：昨天、12月9日 配音）"}
                  </div>
                </div>
              ) : (
                <div className="px-2 py-2 text-[11px] text-slate-400">
                  {language === "en" ? "No matching message records" : "未找到匹配的聊天记录"}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {/* Docked Multi-Select Action Bar */}
      {multiSelectMode && (
        <div
          data-sidebar-multiselect-bar="true"
          className="shrink-0 border-t border-slate-200/80 bg-white/95 px-3 py-2.5"
        >
          <div className="mb-2 flex items-center justify-between text-[11.5px]">
            <span className="font-medium text-slate-700">
              {language === "en"
                ? `${selectedRoomIds.size} selected`
                : `已选 ${selectedRoomIds.size} 项`}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const allVisibleIds = visibleRooms.map((r) => r.id);
                  const allChecked =
                    allVisibleIds.length > 0 &&
                    allVisibleIds.every((id) => selectedRoomIds.has(id));
                  if (allChecked) {
                    setSelectedRoomIds(new Set());
                  } else {
                    setSelectedRoomIds(new Set(allVisibleIds));
                  }
                }}
                className="text-slate-600 transition hover:text-slate-900"
              >
                {visibleRooms.length > 0 && visibleRooms.every((r) => selectedRoomIds.has(r.id))
                  ? language === "en"
                    ? "Deselect all"
                    : "取消全选"
                  : language === "en"
                    ? "Select all"
                    : "全选"}
              </button>
              <span className="text-slate-300">·</span>
              <button
                type="button"
                onClick={exitMultiSelect}
                className="text-slate-500 transition hover:text-slate-800"
              >
                {language === "en" ? "Cancel" : "取消"}
              </button>
            </div>
          </div>
          <div className={onRequestBatchCreateGroup ? "grid grid-cols-2 gap-2" : ""}>
            {onRequestBatchCreateGroup && (
              <button
                type="button"
                disabled={selectedGroupPersonas.length === 0}
                onClick={() => {
                  if (selectedRooms.length === 0 || selectedGroupPersonas.length === 0) return;
                  onRequestBatchCreateGroup(selectedRooms, selectedGroupPersonas, exitMultiSelect);
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Users className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {language === "en"
                    ? `Group (${selectedGroupPersonas.length})`
                    : `建群 (${selectedGroupPersonas.length})`}
                </span>
              </button>
            )}
            <button
              type="button"
              disabled={selectedRoomIds.size === 0}
              onClick={() => {
                if (selectedRooms.length === 0) return;
                if (onRequestBatchDeleteRooms) {
                  onRequestBatchDeleteRooms(selectedRooms, exitMultiSelect);
                } else if (selectedRooms.length === 1) {
                  onRequestDeleteRoom(selectedRooms[0]);
                }
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                {language === "en"
                  ? `Delete (${selectedRoomIds.size})`
                  : `删除 (${selectedRoomIds.size})`}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* Right-Click Context Menu */}
      {contextMenu && (
        createPortal(
        <div
          role="menu"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-50 w-44 rounded-xl border border-slate-200/90 bg-white/95 p-1 shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = contextMenu.room.id;
              setContextMenu(null);
              setMultiSelectMode(true);
              setSelectedRoomIds((prev) => {
                const next = new Set(prev);
                next.add(id);
                return next;
              });
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 transition hover:bg-slate-100"
          >
            <CheckSquare className="h-3.5 w-3.5 text-slate-500" />
            <span>{language === "en" ? "Select multiple" : "多选"}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = contextMenu.room;
              setContextMenu(null);
              onTogglePin(target);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 transition hover:bg-slate-100"
          >
            {contextMenu.room.pinned ? (
              <PinOff className="h-3.5 w-3.5 text-amber-600" />
            ) : (
              <Pin className="h-3.5 w-3.5 text-slate-500" />
            )}
            <span>{contextMenu.room.pinned ? t("sidebar.unpin") : t("sidebar.pin")}</span>
          </button>
          {(contextMenu.room.kind || "direct") === "direct" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = contextMenu.room;
                setContextMenu(null);
                requestToggleManager(target);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 transition hover:bg-slate-100"
            >
              <span
                className="h-3.5 w-3.5 shrink-0 rounded-full border-2"
                style={{ borderColor: isManagerRoom(contextMenu.room) ? "#94a3b8" : "#ef4444" }}
              />
              <span className="whitespace-nowrap">
                {isManagerRoom(contextMenu.room)
                  ? language === "en"
                    ? "Demote to employee"
                    : "降为员工"
                  : language === "en"
                    ? "Promote to manager"
                    : "升为主管"}
              </span>
            </button>
          )}
          <div className="my-1 h-px bg-slate-100" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = contextMenu.room;
              setContextMenu(null);
              onRequestDeleteRoom(target);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 transition hover:bg-slate-100"
          >
            <EyeOff className="h-3.5 w-3.5" />
            <span>{t("sidebar.delete")}</span>
          </button>
        </div>,
        document.body,
      )
      )}

      {/* Bottom Settings Button (shown only on mobile overlay when ActivityRail is hidden) */}
      {showBrandAndSettings && (
        <div className="shrink-0 border-t border-slate-200/70 p-2.5">
          <button
            type="button"
            onClick={onOpenSettings}
            title={t("sidebar.openSettings")}
            className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs text-slate-600 transition hover:bg-slate-200/60 hover:text-slate-900"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Settings className="h-4 w-4 shrink-0 text-slate-500" />
              <span className="truncate font-medium">{t("common.settings")}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {hasAppUpdate && (
                <span
                  title={language === "en" ? "Software update available" : "有可用软件更新"}
                  className="h-2 w-2 rounded-full bg-rose-500"
                />
              )}
              <span
                title={isLive ? `${t("sidebar.modelOnline")}: ${health?.llm.model}` : t("sidebar.demoMode")}
                className={`h-2 w-2 shrink-0 rounded-full ${
                  isLive ? "bg-emerald-500" : "bg-amber-400"
                }`}
              />
            </span>
          </button>
        </div>
      )}
    </aside>
  );
});
