import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, EyeOff, FolderOpen, Loader2, Menu, RefreshCw, RotateCcw, Users } from "lucide-react";
import { Toaster, toast } from "sonner";
import {
  api,
  isHiddenChildSubRoom,
  isWorkflowSubRoom,
  type ApprovalDecision,
  type ChatAttachment,
  type ChatMessage,
  type ExecutionStep,
  type GroupOriginExcerpt,
  type HealthInfo,
  type InteractivePromptPayload,
  type IosSimulatorPluginStatus,
  type LlmProviderMode,
  type LlmSwitchedEvent,
  type PendingApprovalRequest,
  type PermissionProfilePreset,
  type Persona,
  type RewindFilePreviewItem,
  type ScheduledTask,
  type ScheduledTaskMode,
  type SegmentResponse,
  type SopHubSnapshot,
  type TaskPlanStep,
  type TrailEntry,
  type TurnTrace,
  type VirtualRoom,
  type WorkflowRunState,
} from "./api";
import { ActivityRail } from "./components/ActivityRail";
import { ChatInfoSheet } from "./components/ChatInfoSheet";
import { ChatStage } from "./components/ChatStage";
import { ContactDetailStage } from "./components/ContactDetailStage";
import { ContactsSidebar } from "./components/ContactsSidebar";
import { DraftStage } from "./components/DraftStage";
import type { LiveReviewState } from "./components/GroupReviewStage";
import { HistorySearchDialog } from "./components/HistorySearchDialog";
import { LanAuthGate } from "./components/LanAuthGate";
import { MobileNavDrawer } from "./components/MobileNavDrawer";
import { PersonaAvatar } from "./components/PersonaAvatar";
import { PersonaProfileModal } from "./components/PersonaProfileModal";
import { ResizableDivider } from "./components/ResizableDivider";
import {
  RightPaneHost,
  type RightPaneQuickPanelItem,
  type SuggestedArtifactItem,
} from "./components/RightPaneHost";
import { RoomAuthModal } from "./components/RoomAuthModal";
import {
  normalizeSettingsTab,
  SettingsWindow,
  type LegacySettingsTabId,
  type SettingsTabId,
} from "./components/SettingsWindow";
import { Sidebar } from "./components/Sidebar";
import { shellBridge, type AppUpdateState } from "./shell-bridge";
import { triggerDevReload } from "./utils/dev-reload";
import {
  DEFAULT_ROOMS_RETRY_DELAYS_MS,
  isAbortError,
  loadBootstrapCriticalAndSecondary,
} from "./utils/bootstrap";
import {
  findLastPersistedMessageId,
  loadRoomLastSeenMap,
  saveRoomLastSeenMap,
  type UnreadEntrySignal,
} from "./utils/scroll-anchor";
import { SummaryBatonDialog } from "./components/SummaryBatonDialog";
import type { LiveTaskPlanState } from "./components/TaskPlanTray";
import {
  BUILTIN_UI_PLUGINS,
  loadUiPluginStates,
  saveUiPluginStates,
  type UiPluginId,
  type UiPluginStateMap,
} from "./plugins";
import {
  extractArtifactsFromMessage,
  extractRoomMediaSequence,
} from "./plugins/artifact-extractor";
import {
  CHAT_INFO_PLUGIN_ID,
  CHAT_INFO_TAB_ID,
  createArtifactTab,
  createChatInfoTab,
  loadRightPaneRecent,
  recordRightPaneRecent,
  removeRightPaneRecent,
  type RightPaneRecentItem,
  type RightPaneTab,
} from "./plugins/right-pane-tabs";
import {
  abandonSquadFlow,
  connectSquadBackendSync,
  createSquadBoardTab,
  executeShallowSquadDispatch,
  extractGroupReviewFromMessage,
  extractSquadPlanFromMessage,
  findLatestSquadRecordForRoom,
  getActiveSquadGroupForRoom,
  getAllSquadLiveFlows,
  getPausedSquadRecordForRoom,
  getSquadDispatchRecord,
  getSquadLiveFlow,
  hasGroupActiveWorkflow,
  isAutoConjuredHostPersona,
  isEphemeralSquadPersona,
  isShortExecuteConfirmation,
  pauseSquadFlowForSteer,
  recordSquadFollowUpForGroup,
  resolveExplicitMentionInGroupClient,
  resolveGroupDefaultSpeakerClient,
  resolveGroupLeadPersonaClient,
  resolveGroupReviewTargets,
  resolveSquadWorkflowTargetGroup,
  resumeSquadFlow,
  SQUAD_BOARD_PLUGIN_ID,
  SQUAD_BOARD_TAB_ID,
  SquadBoardTab,
  stopSquadFlowByRoom,
  subscribeSquadLiveFlow,
  subscribeSquadProgress,
  type SquadDelegateSpec,
  type SquadDispatchRunRecord,
  type SquadLiveFlowSnapshot,
  type SquadPlanSpec,
  type SquadRemoveSpec,
} from "./plugins/squad-board";
import {
  computeRoomResourceActivityByRoom,
  computeScheduleIndicator,
  computeWaitingScheduleByRoom,
  createSchedulerTab,
  isProgrammaticWaitTask,
  SCHEDULER_PLUGIN_ID,
  SCHEDULER_TAB_ID,
  SchedulerTab,
  type ScheduleIndicatorState,
} from "./plugins/scheduler";
import {
  createIosSimulatorTab,
  IOS_SIMULATOR_PLUGIN_ID,
  IOS_SIMULATOR_TAB_ID,
  IosSimulatorTab,
} from "./plugins/ios-simulator";
import {
  createWorkflowBoardTab,
  WORKFLOW_BOARD_PLUGIN_ID,
  WorkflowBoardTab,
} from "./plugins/workflow-board";
import type { WorkflowStageLivePatch } from "./plugins/workflow-board/WorkflowBoardTab";
import {
  DEFAULT_FONT_SCALE,
  formatChatBodyFontPx,
  formatFontScalePercent,
  useAppPreferences,
} from "./preferences";
import { TokenOptimizationStage } from "./components/TokenOptimizationStage";
import { QuotaMonitorStage } from "./components/QuotaMonitorStage";
import { WorkflowOverviewStage } from "./components/WorkflowOverviewStage";
import {
  computeWorkflowRailIndicator,
  mergeWorkflowDeliveryEventByRevision,
  mergeWorkflowRunByRevision,
  mergeWorkflowRunsSnapshotByRevision,
  mergeWorkflowStageLivePatch,
} from "./utils/workflow-overview-model";
import { notifyQuotaTurnFinished } from "./utils/quota-store";
import {
  findDirectRoomForPersona,
  isManagerRoom,
  MANAGER_PROMOTE_HINT,
  OPEN_ROOM_EVENT,
  primaryPersonaOf,
  registerManagerToggle,
  syncManagerNames,
} from "./utils/manager-registry";
import { playNotificationSlotSound } from "./audio";
import {
  buildRoomActivityStatusMap,
  loadUnreadRoomStatuses,
  mergeFreshRoomList,
  mergeFreshRoomSnapshot,
  resolveTerminalUnreadStatus,
  saveUnreadRoomStatuses,
  type LiveRoomTurnStatus,
  type UnreadRoomStatus,
} from "./utils/room-status";
import {
  clearDraftForKey,
  DRAFT_FALLBACK_KEY,
  getComposerDraftKey,
  isSystemSquadDispatchText,
  readDraftAttachments,
  readDraftText,
  writeDraftAttachments,
  writeDraftText,
} from "./utils/composer-drafts";
import {
  DEFAULT_SETTINGS_SUB_TABS,
  LEGACY_LAST_ROOM_STORAGE_KEY,
  loadPersistedWorkspaceState,
  savePersistedWorkspaceState,
  type PersistedWorkspaceState,
  type RailSectionId,
  type SelectedContactRef,
  type SettingsSubTabState,
} from "./workspace-state";

const LAYOUT_STORAGE_KEY = "tedcub_layout_v2";
const DISMISSED_PROMPTS_STORAGE_KEY = "tedcub_dismissed_prompts_v1";

function loadDismissedPromptIds(): Record<string, boolean> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(DISMISSED_PROMPTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const id of parsed) {
      if (typeof id === "string" && id.trim()) out[id] = true;
    }
    return out;
  } catch {
    return {};
  }
}

function saveDismissedPromptIds(map: Record<string, boolean>): void {
  if (typeof window === "undefined") return;
  try {
    const ids = Object.keys(map).filter((k) => map[k]).slice(-60);
    if (ids.length === 0) {
      window.localStorage.removeItem(DISMISSED_PROMPTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(DISMISSED_PROMPTS_STORAGE_KEY, JSON.stringify(ids));
    }
  } catch {
    // ignore storage errors
  }
}

const PANE_ANIMATION_MS = 260;
const RIGHT_PANE_HIBERNATE_MS = 60_000;

type PaneMode = "left" | "right" | "expanded";

const LAYOUT_LIMITS = {
  RAIL_WIDTH: 76,
  LEFT_MIN: 216,
  LEFT_MAX: 420,
  LEFT_DEFAULT: 320,
  RIGHT_MIN: 280,
  RIGHT_MAX: 960,
  RIGHT_DEFAULT: 320,
  CENTER_MIN: 340,
} as const;

interface PersistedLayout {
  leftCollapsed: boolean;
  leftWidth: number;
  rightWidth: number;
}

function loadPersistedLayout(): PersistedLayout {
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedLayout>;
      const leftWidth =
        typeof parsed.leftWidth === "number" && Number.isFinite(parsed.leftWidth)
          ? Math.max(LAYOUT_LIMITS.LEFT_MIN, Math.min(LAYOUT_LIMITS.LEFT_MAX, Math.round(parsed.leftWidth)))
          : LAYOUT_LIMITS.LEFT_DEFAULT;
      const rightWidth =
        typeof parsed.rightWidth === "number" && Number.isFinite(parsed.rightWidth)
          ? Math.max(LAYOUT_LIMITS.RIGHT_MIN, Math.min(LAYOUT_LIMITS.RIGHT_MAX, Math.round(parsed.rightWidth)))
          : LAYOUT_LIMITS.RIGHT_DEFAULT;
      return {
        leftCollapsed: Boolean(parsed.leftCollapsed),
        leftWidth,
        rightWidth,
      };
    }
  } catch {
    // ignore storage errors
  }
  return {
    leftCollapsed: false,
    leftWidth: LAYOUT_LIMITS.LEFT_DEFAULT,
    rightWidth: LAYOUT_LIMITS.RIGHT_DEFAULT,
  };
}

function readStorage(key: string): string {
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeStorage(key: string, val: string): void {
  try {
    if (val) window.localStorage.setItem(key, val);
    else window.localStorage.removeItem(key);
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export default function App() {
  const {
    resolvedTheme,
    language,
    sound,
    stepFontScale,
    resetFontScale,
    t,
  } = useAppPreferences();
  const soundPrefsRef = useRef(sound);
  soundPrefsRef.current = sound;

  // Synchronously load the persisted workspace view snapshot so refreshes restore
  // the exact last screen (New Chat, specific room/segment, Settings tab, overlays, right pane)
  // without ever snapping back to a hardcoded room or flashing.
  const initialWorkspaceRef = useRef<PersistedWorkspaceState | null | undefined>(undefined);
  if (initialWorkspaceRef.current === undefined) {
    initialWorkspaceRef.current = loadPersistedWorkspaceState();
  }
  const initialWorkspace = initialWorkspaceRef.current;

  const [booting, setBooting] = useState<boolean>(true);
  const [roomsLoadStatus, setRoomsLoadStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [roomsLoadError, setRoomsLoadError] = useState<string | null>(null);
  const [slowBoot, setSlowBoot] = useState<boolean>(false);
  const [retryingRooms, setRetryingRooms] = useState<boolean>(false);
  const bootAbortRef = useRef<AbortController | null>(null);
  const isLocalHostOrigin =
    typeof window !== "undefined" &&
    (window.location.hostname === "127.0.0.1" ||
      window.location.hostname === "localhost" ||
      window.location.hostname === "::1");
  const [lanGate, setLanGate] = useState<{
    checked: boolean;
    enabled: boolean;
    authenticated: boolean;
    isLoopback: boolean;
    pairing: boolean;
    errorMessage: string | null;
  }>(() => ({
    checked: isLocalHostOrigin,
    enabled: true,
    authenticated: isLocalHostOrigin,
    isLoopback: isLocalHostOrigin,
    pairing: false,
    errorMessage: null,
  }));
  const lanReady = lanGate.isLoopback || lanGate.authenticated;
  const workspaceHydratedRef = useRef<boolean>(false);
  const userNavigatedDuringBootRef = useRef<boolean>(false);
  const pendingProfilePersonaIdRef = useRef<string | null>(
    initialWorkspace?.overlays.profilePersonaId ?? null,
  );
  const pendingSegmentRestoreRef = useRef<{
    roomId: string;
    segmentId: string;
    segmentTopic?: string;
    messageId?: string;
  } | null>(
    initialWorkspace?.stage.kind === "room" && initialWorkspace.stage.segmentId
      ? {
          roomId: initialWorkspace.stage.roomId,
          segmentId: initialWorkspace.stage.segmentId,
          segmentTopic: initialWorkspace.stage.segmentTopic,
        }
      : null,
  );

  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [liveTrafficLight, setLiveTrafficLight] = useState<HealthInfo["trafficLight"]>(undefined);
  const [hub, setHub] = useState<SopHubSnapshot | null>(null);
  const [rooms, setRooms] = useState<VirtualRoom[]>([]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string>(
    initialWorkspace?.stage.kind === "room" ? initialWorkspace.stage.roomId : "",
  );
  const [draftMode, setDraftMode] = useState<boolean>(
    initialWorkspace?.stage.kind === "draft",
  );
  const [pendingAiGuidePrompt, setPendingAiGuidePrompt] = useState<string | null>(null);
  const [pendingRoomAutoSend, setPendingRoomAutoSend] = useState<{
    roomId: string;
    prompt: string;
  } | null>(null);
  const [activeRail, setActiveRail] = useState<RailSectionId>(
    initialWorkspace?.rail ?? "chats",
  );
  const [selectedContact, setSelectedContact] = useState<SelectedContactRef | null>(
    initialWorkspace?.selectedContact ?? null,
  );
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState<boolean>(false);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messagesRoomId, setMessagesRoomId] = useState<string>("");
  const [oldestPrevSegId, setOldestPrevSegId] = useState<string | null>(null);
  const [hasMoreOlderMessages, setHasMoreOlderMessages] = useState<boolean>(false);
  const [olderCursor, setOlderCursor] = useState<{ beforeTs: number; beforeId: string | null } | null>(
    null,
  );
  const [loadingOlderMessages, setLoadingOlderMessages] = useState<boolean>(false);
  const [nextSegId, setNextSegId] = useState<string | null>(null);
  const [viewingSegmentRoomId, setViewingSegmentRoomId] = useState<string | null>(null);
  const [viewingSegmentId, setViewingSegmentId] = useState<string | null>(null);
  const [viewingSegmentTopic, setViewingSegmentTopic] = useState<string | undefined>(undefined);

  const [trails, setTrails] = useState<TrailEntry[]>([]);
  const [traces, setTraces] = useState<TurnTrace[]>([]);

  // Composer & live streaming state (per-room/role independent text & attachments)
  const draftTextMemoryRef = useRef<Record<string, string>>({});
  const draftAttachmentsMemoryRef = useRef<Record<string, ChatAttachment[]>>({});
  const initialDraftKey =
    initialWorkspace?.stage.kind === "draft"
      ? DRAFT_FALLBACK_KEY
      : initialWorkspace?.stage.kind === "room" && initialWorkspace.stage.roomId
        ? initialWorkspace.stage.roomId
        : "";
  const [inputText, setInputText] = useState<string>(() =>
    initialDraftKey ? readDraftText(initialDraftKey, draftTextMemoryRef.current) : "",
  );
  const [preferredSquadGroupId, setPreferredSquadGroupId] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<ChatAttachment[]>(() =>
    initialDraftKey ? readDraftAttachments(initialDraftKey, draftAttachmentsMemoryRef.current) : [],
  );
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [backgroundRunningRoomIds, setBackgroundRunningRoomIds] = useState<string[]>([]);
  const [liveRoomTurnStatuses, setLiveRoomTurnStatuses] = useState<
    Record<string, LiveRoomTurnStatus>
  >({});
  const [liveRoomStartedAt, setLiveRoomStartedAt] = useState<Record<string, number>>({});
  const [unreadRoomStatuses, setUnreadRoomStatuses] = useState<Record<string, UnreadRoomStatus>>(
    () => loadUnreadRoomStatuses(),
  );
  const [streamingText, setStreamingText] = useState("");
  const [streamingSteps, setStreamingSteps] = useState<ExecutionStep[]>([]);
  const [liveTaskPlan, setLiveTaskPlan] = useState<LiveTaskPlanState | null>(null);
  const [liveInteractivePrompt, setLiveInteractivePrompt] = useState<{
    roomId: string;
    prompt: InteractivePromptPayload;
  } | null>(null);
  const [dismissedPromptIds, setDismissedPromptIds] = useState<Record<string, boolean>>(() =>
    loadDismissedPromptIds(),
  );
  const [pendingApprovals, setPendingApprovals] = useState<PendingApprovalRequest[]>([]);
  const [globalPendingApprovals, setGlobalPendingApprovals] = useState<PendingApprovalRequest[]>([]);
  const [streamingPersona, setStreamingPersona] = useState<Persona | null>(null);
  const [streamingStartedAt, setStreamingStartedAt] = useState<number | null>(null);
  const [draftNotices, setDraftNotices] = useState<string[]>([]);
  const pendingRoomNoticesRef = useRef<Record<string, ChatMessage[]>>({});
  const pendingPinByRoomRef = useRef<Record<string, { pinned: boolean; token: number }>>({});
  const pinMutationSeqRef = useRef(0);

  const upsertFreshRoom = useCallback((incoming: VirtualRoom) => {
    const pendingPin = pendingPinByRoomRef.current[incoming.id]?.pinned;
    setRooms((prev) => {
      const existing = prev.find((r) => r.id === incoming.id);
      const merged = mergeFreshRoomSnapshot(
        existing,
        incoming,
        pendingPin !== undefined ? { pendingPin } : undefined,
      );
      return existing
        ? prev.map((r) => (r.id === incoming.id ? merged : r))
        : [merged, ...prev];
    });
  }, []);

  const reconcileFreshRoomList = useCallback((incomingList: VirtualRoom[]) => {
    setRooms((prev) => mergeFreshRoomList(incomingList, prev, pendingPinByRoomRef.current));
  }, []);

  // Per-room recent rewind info for one-click Undo banner (also preserves pre-rewind draft cleanly)
  const [lastRewindByRoom, setLastRewindByRoom] = useState<
    Record<
      string,
      {
        rewindId: string;
        removedCount: number;
        mode?: "after" | "before";
        restoredInputText?: string;
        prevDraftText?: string;
        prevAttachments?: ChatAttachment[];
      }
    >
  >({});

  // Inline Group Parallel Cross-Review (`@所有人`) state
  const [reviewRunning, setReviewRunning] = useState(false);
  const [liveReview, setLiveReview] = useState<LiveReviewState | null>(null);

  // Unified Squad Pipeline Flow live snapshots (keyed by groupRoomId) & paused micro-control state
  const [liveSquadFlowsByGroup, setLiveSquadFlowsByGroup] = useState<
    Record<string, SquadLiveFlowSnapshot>
  >({});
  const [pausedSquadRecord, setPausedSquadRecord] = useState<SquadDispatchRunRecord | null>(null);

  // Native Multi-Stage Workflow Runner state (authoritative backend runs + live stage telemetry)
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRunState[]>([]);
  const [workflowLiveStageByKey, setWorkflowLiveStageByKey] = useState<
    Record<string, WorkflowStageLivePatch>
  >({});

  // Clean WeChat-style dialogs (restored from persisted workspace state on refresh)
  const [profilePersona, setProfilePersona] = useState<Persona | null>(null);
  const [showSummaryBaton, setShowSummaryBaton] = useState<boolean>(
    Boolean(initialWorkspace?.stage.kind === "room" && initialWorkspace.overlays.summaryBaton),
  );
  const [showRoomAuthModal, setShowRoomAuthModal] = useState<boolean>(false);
  const [draftAuthPreset, setDraftAuthPreset] = useState<PermissionProfilePreset | null>(null);
  const [showSettingsWindow, setShowSettingsWindow] = useState<boolean>(
    Boolean(initialWorkspace?.settings.open),
  );
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>(
    initialWorkspace?.settings.tab ?? "general",
  );
  const [settingsSubTabs, setSettingsSubTabs] = useState<SettingsSubTabState>(
    initialWorkspace?.settings.subTabs ?? DEFAULT_SETTINGS_SUB_TABS,
  );
  const [appUpdateState, setAppUpdateState] = useState<AppUpdateState | null>(null);
  const [devReloading, setDevReloading] = useState(false);
  const [showSearch, setShowSearch] = useState<boolean>(
    Boolean(initialWorkspace?.stage.kind === "room" && initialWorkspace.overlays.historySearch),
  );
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const flashHighlightMessage = useCallback((messageId: string) => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setHighlightedMessageId(messageId);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedMessageId((cur) => (cur === messageId ? null : cur));
      highlightTimerRef.current = null;
    }, 3200);
  }, []);
  const [confirmPromoteRoom, setConfirmPromoteRoom] = useState<VirtualRoom | null>(null);
  const [confirmStopTask, setConfirmStopTask] = useState<boolean>(false);
  const [confirmDeleteRoom, setConfirmDeleteRoom] = useState<VirtualRoom | null>(null);
  const [deleteRoomError, setDeleteRoomError] = useState<string | null>(null);
  const [deletingRoom, setDeletingRoom] = useState<boolean>(false);
  const [confirmRewind, setConfirmRewind] = useState<{
    room: VirtualRoom;
    msg: ChatMessage;
    mode: "after" | "before";
    loadingPreview?: boolean;
    files?: RewindFilePreviewItem[];
    selectedPaths?: Record<string, boolean>;
  } | null>(null);
  const [rewinding, setRewinding] = useState<boolean>(false);
  const [confirmDissolveGroup, setConfirmDissolveGroup] = useState<VirtualRoom | null>(null);
  const [dissolvingGroup, setDissolvingGroup] = useState<boolean>(false);
  const [confirmBatchDeleteRooms, setConfirmBatchDeleteRooms] = useState<{
    rooms: VirtualRoom[];
    onDone?: () => void;
  } | null>(null);
  const [batchDeletingRooms, setBatchDeletingRooms] = useState<boolean>(false);
  const [confirmBatchCreateGroup, setConfirmBatchCreateGroup] = useState<{
    rooms: VirtualRoom[];
    personas: Persona[];
    onDone?: () => void;
  } | null>(null);
  const [batchGroupNameDraft, setBatchGroupNameDraft] = useState<string>("");
  const [batchCreatingGroup, setBatchCreatingGroup] = useState<boolean>(false);
  const [confirmBatchCleanContacts, setConfirmBatchCleanContacts] = useState<{
    rooms: VirtualRoom[];
    personas: Persona[];
    onDone?: () => void;
  } | null>(null);
  const [batchCleaningContacts, setBatchCleaningContacts] = useState<boolean>(false);

  // Layer 1 UI Plugin states & Right-side Modular Tabbed Workspace Host
  // (Seamlessly migrates legacy `overlays.infoSheet` into the unified RightPaneHost tab strip)
  const legacyInfoOpen = Boolean(
    initialWorkspace?.stage.kind === "room" && initialWorkspace.overlays.infoSheet,
  );
  const [uiPlugins, setUiPlugins] = useState<UiPluginStateMap>(() => loadUiPluginStates());
  const [rightPaneOpen, setRightPaneOpen] = useState<boolean>(
    Boolean(initialWorkspace?.rightPane.open || legacyInfoOpen),
  );
  const [rightPaneTabs, setRightPaneTabs] = useState<RightPaneTab[]>(() => {
    const base = initialWorkspace?.rightPane.tabs ?? [];
    if (legacyInfoOpen && !base.some((t) => t.id === CHAT_INFO_TAB_ID)) {
      return [...base, createChatInfoTab()];
    }
    return base;
  });
  const [activeRightTabId, setActiveRightTabId] = useState<string | null>(() => {
    if (legacyInfoOpen) return CHAT_INFO_TAB_ID;
    return initialWorkspace?.rightPane.activeTabId ?? null;
  });
  const [rightPaneRecent, setRightPaneRecent] = useState<RightPaneRecentItem[]>(() =>
    loadRightPaneRecent(),
  );
  const [rightPaneRevealSeq, setRightPaneRevealSeq] = useState(0);
  const [scheduleRefreshSeq, setScheduleRefreshSeq] = useState(0);
  const [scheduledTasks, setScheduledTasks] = useState<ScheduledTask[]>([]);
  const [scheduleIndicator, setScheduleIndicator] = useState<ScheduleIndicatorState | null>(null);
  const [schedulerPreferredMode, setSchedulerPreferredMode] = useState<ScheduledTaskMode | null>(
    null,
  );
  const [schedulerPreferredModeSeq, setSchedulerPreferredModeSeq] = useState(0);
  const [schedulerFocusTaskId, setSchedulerFocusTaskId] = useState<string | null>(null);
  const [schedulerFocusTaskSeq, setSchedulerFocusTaskSeq] = useState(0);
  const [iosSimStatus, setIosSimStatus] = useState<IosSimulatorPluginStatus | null>(null);

  // Layout Management (Resizable middle & right widths + 3-column Right Pane expand)
  const initialLayoutRef = useRef<PersistedLayout | null>(null);
  if (!initialLayoutRef.current) {
    initialLayoutRef.current = loadPersistedLayout();
  }
  const [leftSidebarWidth, setLeftSidebarWidth] = useState<number>(
    initialLayoutRef.current.leftWidth,
  );
  const [rightDrawerWidth, setRightDrawerWidth] = useState<number>(
    initialLayoutRef.current.rightWidth,
  );
  const [rightDrawerExpanded, setRightDrawerExpanded] = useState<boolean>(
    Boolean(initialWorkspace?.rightPane.open && initialWorkspace?.rightPane.expanded),
  );
  const [chatInfoFocusNameSeq, setChatInfoFocusNameSeq] = useState<number>(0);
  const [resizingPanel, setResizingPanel] = useState<"left" | "right" | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const unifiedCardRef = useRef<HTMLDivElement | null>(null);
  const [cardWidth, setCardWidth] = useState<number>(0);
  const dragStartWidthRef = useRef<number>(0);

  // Right-side reader/file manager is a built-in core capability (always available, never disabled by plugin switches)
  const canToggleRightPane = true;
  const isPreviewOpen = Boolean(rightPaneOpen);
  const hasSystemRightTab = useMemo(
    () => rightPaneTabs.some((t) => t.id === CHAT_INFO_TAB_ID),
    [rightPaneTabs],
  );
  const isRightExpanded = isPreviewOpen && (rightDrawerExpanded || viewportWidth < 680);
  const targetPaneMode: PaneMode = !isPreviewOpen
    ? "left"
    : isRightExpanded
      ? "expanded"
      : "right";

  // Pure-GPU 3-Layer Compositor Sliding State Machine (100% `transform: translate3d` + `opacity`):
  // - Zero per-frame `width` / `margin` animations (runs on macOS CoreAnimation GPU thread at 60/120fps).
  // - Pre-warms RightPaneHost silently after idle so even the very first open slides on Frame 1 (<16ms).
  // - Keeps RightPaneHost warm off-screen (`visibility: hidden`) after closing for instant 0ms re-open.
  // - Fullscreen expand/restore uses inverse-transform header pinning so tabs sweep smoothly right→left
  //   with ZERO per-frame layout reflow and rock-solid pinned top-right controls.
  const [rightPaneMounted, setRightPaneMounted] = useState<boolean>(() => isPreviewOpen);
  const rightPaneMountedRef = useRef<boolean>(rightPaneMounted);
  rightPaneMountedRef.current = rightPaneMounted;
  const [visualPaneMode, setVisualPaneMode] = useState<PaneMode>(() => targetPaneMode);
  const visualPaneModeRef = useRef<PaneMode>(visualPaneMode);
  visualPaneModeRef.current = visualPaneMode;
  const [rightFullWidth, setRightFullWidth] = useState<boolean>(() => targetPaneMode === "expanded");
  const rightFullWidthRef = useRef<boolean>(rightFullWidth);
  rightFullWidthRef.current = rightFullWidth;
  const [centerWidthMode, setCenterWidthMode] = useState<"left" | "right">(() =>
    targetPaneMode === "left" ? "left" : "right",
  );
  const [isPaneAnimating, setIsPaneAnimating] = useState<boolean>(false);
  const [rightPaneBodyHibernated, setRightPaneBodyHibernated] = useState<boolean>(false);
  const paneAnimTimerRef = useRef<number | null>(null);
  const paneRaf1Ref = useRef<number | null>(null);
  const panePrewarmTimerRef = useRef<number | null>(null);
  const prevTargetPaneModeRef = useRef<PaneMode>(targetPaneMode);

  // Idle memory guard: if Right Pane stays closed for 60s, hibernate heavy file previews (PDF/video/image/xlsx)
  // while keeping the lightweight RightPaneHost shell warm for 0ms Frame-1 slide-in on next open.
  useEffect(() => {
    if (isPreviewOpen) {
      setRightPaneBodyHibernated(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setRightPaneBodyHibernated(true);
    }, RIGHT_PANE_HIBERNATE_MS);
    return () => window.clearTimeout(timer);
  }, [isPreviewOpen]);

  // Idle pre-warm: mount RightPaneHost quietly off-screen 600ms after boot so even the 1st click is 0ms instant
  useEffect(() => {
    if (rightPaneMounted) return;
    panePrewarmTimerRef.current = window.setTimeout(() => {
      panePrewarmTimerRef.current = null;
      setRightPaneMounted(true);
    }, 600);
    return () => {
      if (panePrewarmTimerRef.current !== null) {
        window.clearTimeout(panePrewarmTimerRef.current);
        panePrewarmTimerRef.current = null;
      }
    };
  }, [rightPaneMounted]);

  useEffect(() => {
    return () => {
      if (paneAnimTimerRef.current !== null) window.clearTimeout(paneAnimTimerRef.current);
      if (paneRaf1Ref.current !== null) window.cancelAnimationFrame(paneRaf1Ref.current);
      if (panePrewarmTimerRef.current !== null) window.clearTimeout(panePrewarmTimerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    const el = unifiedCardRef.current;
    if (!el) return;
    const syncWidth = () => {
      const next = Math.round(el.clientWidth);
      if (next > 0) {
        setCardWidth((prev) => (prev === next ? prev : next));
      }
    };
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const next = Math.round(entry ? entry.contentRect.width : el.clientWidth);
      if (next > 0) {
        setCardWidth((prev) => (prev === next ? prev : next));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const isChatInfoOpen = Boolean(
    isPreviewOpen &&
      hasSystemRightTab &&
      activeRightTabId === CHAT_INFO_TAB_ID,
  );
  const isSquadBoardOpen = Boolean(
    isPreviewOpen &&
      rightPaneTabs.some((t) => t.id === SQUAD_BOARD_TAB_ID) &&
      activeRightTabId === SQUAD_BOARD_TAB_ID,
  );
  const isSchedulerOpen = Boolean(
    isPreviewOpen &&
      rightPaneTabs.some((t) => t.id === SCHEDULER_TAB_ID) &&
      activeRightTabId === SCHEDULER_TAB_ID,
  );

  useEffect(() => {
    const onWinResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onWinResize);
    return () => window.removeEventListener("resize", onWinResize);
  }, []);

  // Suppress browser/WKWebView context menu ("Reload / Inspect Element") across the app UI,
  // while keeping the native OS menu whenever the user selects text or right-clicks inside an editable input.
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable ||
            target.closest("input, textarea, [contenteditable='true']")),
      );
      const hasSelection = Boolean(window.getSelection()?.toString().trim());
      if (!isEditable && !hasSelection) {
        e.preventDefault();
      }
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        LAYOUT_STORAGE_KEY,
        JSON.stringify({
          leftCollapsed: false,
          leftWidth: leftSidebarWidth,
          rightWidth: rightDrawerWidth,
        } satisfies PersistedLayout),
      );
    } catch {
      // ignore storage errors
    }
  }, [leftSidebarWidth, rightDrawerWidth]);

  // Two-column mutual-exclusion widths: Left only shares the unified card with Center,
  // and Right only shares the unified card with Center — maximizing breathing room for both!
  const hasDesktopLeft = viewportWidth >= 768;
  const effectiveCardWidth = useMemo(() => {
    if (cardWidth > 0) return cardWidth;
    return Math.max(
      320,
      hasDesktopLeft
        ? viewportWidth - LAYOUT_LIMITS.RAIL_WIDTH - 10
        : viewportWidth - 2,
    );
  }, [cardWidth, hasDesktopLeft, viewportWidth]);

  const effectiveLeftWidth = useMemo(() => {
    const maxByCard = Math.max(
      LAYOUT_LIMITS.LEFT_MIN,
      effectiveCardWidth - LAYOUT_LIMITS.CENTER_MIN,
    );
    return Math.round(
      Math.max(
        LAYOUT_LIMITS.LEFT_MIN,
        Math.min(LAYOUT_LIMITS.LEFT_MAX, maxByCard, leftSidebarWidth),
      ),
    );
  }, [effectiveCardWidth, leftSidebarWidth]);

  const effectiveRightWidth = useMemo(() => {
    if (viewportWidth < 680) return effectiveCardWidth;
    const maxByCard = Math.max(
      LAYOUT_LIMITS.RIGHT_MIN,
      effectiveCardWidth - LAYOUT_LIMITS.CENTER_MIN,
    );
    return Math.round(
      Math.max(
        LAYOUT_LIMITS.RIGHT_MIN,
        Math.min(LAYOUT_LIMITS.RIGHT_MAX, maxByCard, rightDrawerWidth),
      ),
    );
  }, [viewportWidth, effectiveCardWidth, rightDrawerWidth]);

  useEffect(() => {
    if (prevTargetPaneModeRef.current === targetPaneMode) return;
    const fromMode = visualPaneModeRef.current;
    prevTargetPaneModeRef.current = targetPaneMode;

    if (paneAnimTimerRef.current !== null) {
      window.clearTimeout(paneAnimTimerRef.current);
      paneAnimTimerRef.current = null;
    }
    if (paneRaf1Ref.current !== null) {
      window.cancelAnimationFrame(paneRaf1Ref.current);
      paneRaf1Ref.current = null;
    }

    if (fromMode === targetPaneMode) {
      if (targetPaneMode !== "left" && !rightPaneMountedRef.current) {
        setRightPaneMounted(true);
      }
      setIsPaneAnimating(false);
      setRightFullWidth(targetPaneMode === "expanded");
      setCenterWidthMode(targetPaneMode === "left" ? "left" : "right");
      setVisualPaneMode(targetPaneMode);
      return;
    }

    const scheduleSettle = (nextMode: PaneMode) => {
      paneAnimTimerRef.current = window.setTimeout(() => {
        paneAnimTimerRef.current = null;
        setIsPaneAnimating(false);
        setRightFullWidth(nextMode === "expanded");
        setCenterWidthMode(nextMode === "left" ? "left" : "right");
      }, PANE_ANIMATION_MS + 35);
    };

    // Phase 1 (Pre-Frame):
    // Always arm `isPaneAnimating(true)` BEFORE changing `visualPaneMode` so that:
    // - incoming layers clear `visibility: hidden` (`--idle-hidden`) while still off-screen,
    // - `--animating` (`transition` + `will-change: transform`) is committed on GPU layers first,
    // - any pre-slide width setup (`rightFullWidth` / `centerWidthMode`) settles in Frame 0.
    // This guarantees WebKit/WKWebView never drops Frame 1 or skips the CSS slide transition.
    if (targetPaneMode !== "left" && !rightPaneMountedRef.current) {
      setRightPaneMounted(true);
    }
    if (targetPaneMode === "expanded" && !rightFullWidthRef.current) {
      setRightFullWidth(true);
    }
    if (targetPaneMode === "right" && fromMode === "left") {
      if (effectiveRightWidth < effectiveLeftWidth) {
        setCenterWidthMode("right");
      }
    } else if (targetPaneMode === "left" && fromMode !== "left") {
      if (effectiveLeftWidth < effectiveRightWidth) {
        setCenterWidthMode("left");
      }
    }
    setIsPaneAnimating(true);

    // Phase 2 (Slide Frame):
    // Wait for Pre-Frame paint/compositor commit (double rAF; 120ms fallback only if tab is throttled)
    // before mutating `visualPaneMode` so only `transform`/`opacity` animate during the slide.
    let started = false;
    const startSlide = () => {
      if (started) return;
      started = true;
      if (paneRaf1Ref.current !== null) {
        window.cancelAnimationFrame(paneRaf1Ref.current);
        paneRaf1Ref.current = null;
      }
      if (paneAnimTimerRef.current !== null) {
        window.clearTimeout(paneAnimTimerRef.current);
        paneAnimTimerRef.current = null;
      }
      setVisualPaneMode(targetPaneMode);
      scheduleSettle(targetPaneMode);
    };

    paneRaf1Ref.current = window.requestAnimationFrame(() => {
      paneRaf1Ref.current = window.requestAnimationFrame(startSlide);
    });
    paneAnimTimerRef.current = window.setTimeout(startSlide, 120);
  }, [targetPaneMode, effectiveLeftWidth, effectiveRightWidth]);

  const clampLeftWidth = useCallback(
    (candidate: number, cw = effectiveCardWidth) => {
      const maxByCard = Math.max(LAYOUT_LIMITS.LEFT_MIN, cw - LAYOUT_LIMITS.CENTER_MIN);
      return Math.round(
        Math.max(LAYOUT_LIMITS.LEFT_MIN, Math.min(LAYOUT_LIMITS.LEFT_MAX, maxByCard, candidate)),
      );
    },
    [effectiveCardWidth],
  );

  const clampRightWidth = useCallback(
    (candidate: number, cw = effectiveCardWidth) => {
      const maxByCard = Math.max(LAYOUT_LIMITS.RIGHT_MIN, cw - LAYOUT_LIMITS.CENTER_MIN);
      return Math.round(
        Math.max(LAYOUT_LIMITS.RIGHT_MIN, Math.min(LAYOUT_LIMITS.RIGHT_MAX, maxByCard, candidate)),
      );
    },
    [effectiveCardWidth],
  );

  const handleCollapseRightPane = useCallback(() => {
    setRightPaneOpen(false);
    setRightDrawerExpanded(false);
  }, []);

  const handleToggleUiPlugin = useCallback((id: UiPluginId) => {
    setUiPlugins((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      saveUiPluginStates(next);
      if (!next[id] && (id === "squad-board" || id === "workflow-board" || id === "scheduler")) {
        setRightPaneTabs((prevTabs) => {
          const remaining = prevTabs.filter((t) => t.pluginId !== id);
          if (remaining.length === 0) {
            setActiveRightTabId(null);
          } else {
            setActiveRightTabId((curr) =>
              remaining.some((t) => t.id === curr) ? curr : remaining[0].id,
            );
          }
          return remaining;
        });
      }
      return next;
    });
  }, []);

  const handleOpenArtifact = useCallback((filePath: string, label?: string) => {
    const clean = filePath.trim();
    if (!clean) return;
    const nextTab = createArtifactTab(clean, label);
    setRightPaneTabs((prev) => {
      const existing = prev.find((t) => t.id === nextTab.id);
      if (existing) return prev;
      return [...prev, nextTab];
    });
    setActiveRightTabId(nextTab.id);
    setRightPaneRecent((prev) => recordRightPaneRecent(prev, nextTab));
    setRightPaneRevealSeq((n) => n + 1);
    setRightPaneOpen(true);
  }, []);

  const handleReplaceArtifactTab = useCallback(
    (tabId: string, filePath: string, label?: string) => {
      const clean = filePath.trim();
      if (!clean) return;
      const nextTab = createArtifactTab(clean, label);
      setRightPaneTabs((prev) => {
        const alreadyOpen = prev.some((t) => t.id === nextTab.id);
        if (alreadyOpen) return prev;
        const idx = prev.findIndex((t) => t.id === tabId);
        if (idx === -1) return [...prev, nextTab];
        const next = prev.slice();
        next[idx] = nextTab;
        return next;
      });
      setActiveRightTabId(nextTab.id);
      setRightPaneRecent((prev) => recordRightPaneRecent(prev, nextTab));
    },
    [],
  );

  const handleCloseRightTab = useCallback(
    (tabId: string) => {
      const idx = rightPaneTabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return;
      if (tabId === IOS_SIMULATOR_TAB_ID) {
        void api
          .notifyIosSimulatorTabClosed()
          .then((res) => {
            if (res.status) setIosSimStatus(res.status);
          })
          .catch(() => {});
      }
      const next = rightPaneTabs.filter((t) => t.id !== tabId);
      setRightPaneTabs(next);
      if (next.length === 0) {
        // Fall back to the default Workspace ("工作台") tab while keeping the right pane open
        setActiveRightTabId(null);
      } else if (activeRightTabId === tabId) {
        const fallback = next[Math.min(idx, next.length - 1)] || next[0];
        setActiveRightTabId(fallback ? fallback.id : null);
      }
    },
    [rightPaneTabs, activeRightTabId],
  );

  const handleRemoveRightRecent = useCallback((id: string) => {
    setRightPaneRecent((prev) => removeRightPaneRecent(prev, id));
  }, []);

  const enabledUiPluginsCount = useMemo(
    () => BUILTIN_UI_PLUGINS.filter((p) => uiPlugins[p.id]).length,
    [uiPlugins],
  );

  const skipNextLoadRoomIdRef = useRef<string | null>(null);
  const loadSeqRef = useRef<number>(0);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const steerInterruptInProgressRef = useRef<boolean>(false);
  const steerCancelledByStopRef = useRef<boolean>(false);
  const reattachAbortRef = useRef<AbortController | null>(null);
  const activeTurnRoomIdRef = useRef<string>("");
  const activeTurnRunIdRef = useRef<string>("");
  const stopFallbackTimerRef = useRef<number | null>(null);
  const detachedStreamsRef = useRef<WeakSet<AbortController>>(new WeakSet());
  const activeRoomIdRef = useRef<string>(activeRoomId);
  activeRoomIdRef.current = activeRoomId;
  const roomsRef = useRef<VirtualRoom[]>(rooms);
  roomsRef.current = rooms;
  const draftModeRef = useRef<boolean>(draftMode);
  draftModeRef.current = draftMode;
  const activeRailRef = useRef<RailSectionId>(activeRail);
  activeRailRef.current = activeRail;
  const nextSegIdRef = useRef<string | null>(nextSegId);
  nextSegIdRef.current = nextSegId;
  const paginationMetaRef = useRef({
    oldestPrevSegId,
    hasMoreOlderMessages,
    olderCursor,
  });
  paginationMetaRef.current = { oldestPrevSegId, hasMoreOlderMessages, olderCursor };
  const viewingSegmentRoomIdRef = useRef<string | null>(viewingSegmentRoomId);
  viewingSegmentRoomIdRef.current = viewingSegmentRoomId;
  const globalTurnSseSnapshotReceivedRef = useRef<boolean>(false);
  const prevSquadLiveGroupIdsRef = useRef<Set<string>>(new Set());
  const liveRoomTurnStatusesRef = useRef<Record<string, LiveRoomTurnStatus>>(liveRoomTurnStatuses);
  liveRoomTurnStatusesRef.current = liveRoomTurnStatuses;
  const backgroundRunningRoomIdsRef = useRef<string[]>(backgroundRunningRoomIds);
  backgroundRunningRoomIdsRef.current = backgroundRunningRoomIds;
  const roomMessagesCacheRef = useRef<Map<string, SegmentResponse>>(new Map());
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  interface RoomLiveTurnSnapshot {
    kind: "chat" | "group_review";
    runId: string;
    startedAt: number | null;
    steps: ExecutionStep[];
    text: string;
    plan: LiveTaskPlanState | null;
    persona: Persona | null;
    pendingApprovals: PendingApprovalRequest[];
    interactivePrompt: { roomId: string; prompt: InteractivePromptPayload } | null;
    review: LiveReviewState | null;
    optimisticUserMsg?: ChatMessage;
  }
  const roomLiveTurnCacheRef = useRef<Map<string, RoomLiveTurnSnapshot>>(new Map());
  const liveForegroundRef = useRef({
    sending: false,
    reviewRunning: false,
    streamingText: "",
    streamingSteps: [] as ExecutionStep[],
    pendingApprovals: [] as PendingApprovalRequest[],
    streamingPersona: null as Persona | null,
    streamingStartedAt: null as number | null,
    liveTaskPlan: null as LiveTaskPlanState | null,
    liveInteractivePrompt: null as { roomId: string; prompt: InteractivePromptPayload } | null,
    liveReview: null as LiveReviewState | null,
  });
  liveForegroundRef.current = {
    sending,
    reviewRunning,
    streamingText,
    streamingSteps,
    pendingApprovals,
    streamingPersona,
    streamingStartedAt,
    liveTaskPlan,
    liveInteractivePrompt,
    liveReview,
  };
  const liveRoomRunIdsRef = useRef<Record<string, string>>({});
  const notifiedNoticeKeysRef = useRef<Set<string>>(new Set());
  const unreadRoomStatusesRef = useRef<Record<string, UnreadRoomStatus>>(unreadRoomStatuses);
  unreadRoomStatusesRef.current = unreadRoomStatuses;
  const roomLastSeenMessageIdRef = useRef<Record<string, string>>(loadRoomLastSeenMap());
  const recordRoomLastSeen = useCallback((roomId: string, msgId: string) => {
    if (!roomId || !msgId) return;
    if (roomLastSeenMessageIdRef.current[roomId] === msgId) return;
    roomLastSeenMessageIdRef.current[roomId] = msgId;
    saveRoomLastSeenMap(roomLastSeenMessageIdRef.current);
  }, []);
  const roomFreshVersionRef = useRef<Record<string, number>>({});
  const [roomFreshVersions, setRoomFreshVersions] = useState<Record<string, number>>({});
  const bumpRoomFreshVersion = useCallback((roomId: string) => {
    if (!roomId) return;
    const next = (roomFreshVersionRef.current[roomId] || 0) + 1;
    roomFreshVersionRef.current = {
      ...roomFreshVersionRef.current,
      [roomId]: next,
    };
    setRoomFreshVersions((prev) => ({ ...prev, [roomId]: next }));
  }, []);
  const [unreadEntrySignal, setUnreadEntrySignal] = useState<UnreadEntrySignal | null>(null);
  const triggerUnreadEntryForRoom = useCallback(
    (roomId: string, requireFreshFetch = false) => {
      if (!roomId || !unreadRoomStatusesRef.current[roomId]) return;
      const currentVer = roomFreshVersionRef.current[roomId] || 0;
      setUnreadEntrySignal({
        roomId,
        afterMessageId: roomLastSeenMessageIdRef.current[roomId] ?? null,
        seq: Date.now(),
        minFreshVersion: requireFreshFetch ? currentVer + 1 : currentVer,
      });
    },
    [],
  );
  const consumeUnreadEntrySignal = useCallback((roomId: string) => {
    setUnreadEntrySignal((prev) => (prev && prev.roomId === roomId ? null : prev));
  }, []);
  const markedTerminalRunIdsRef = useRef<Set<string>>(new Set());

  const recordMarkedRunId = useCallback((runId?: string) => {
    if (!runId) return;
    const set = markedTerminalRunIdsRef.current;
    set.add(runId);
    if (set.size > 200) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }, []);

  const createClientRunId = useCallback(
    () => `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    [],
  );

  const clearUnreadRoomStatus = useCallback((roomId: string) => {
    if (!roomId) return;
    if (unreadRoomStatusesRef.current[roomId]) {
      const nextRef = { ...unreadRoomStatusesRef.current };
      delete nextRef[roomId];
      unreadRoomStatusesRef.current = nextRef;
    }
    setUnreadRoomStatuses((prev) => {
      if (!(roomId in prev)) return prev;
      const next = { ...prev };
      delete next[roomId];
      saveUnreadRoomStatuses(next);
      return next;
    });
  }, []);

  const markUnreadRoomStatus = useCallback((roomId: string, status: UnreadRoomStatus) => {
    if (!roomId) return;
    unreadRoomStatusesRef.current = {
      ...unreadRoomStatusesRef.current,
      [roomId]: status,
    };
    setUnreadRoomStatuses((prev) => {
      if (prev[roomId] === status) return prev;
      const next = { ...prev, [roomId]: status };
      saveUnreadRoomStatuses(next);
      return next;
    });
  }, []);

  const acknowledgeRoomUnread = useCallback(
    (roomId: string) => {
      if (!roomId || !unreadRoomStatusesRef.current[roomId]) return;
      clearUnreadRoomStatus(roomId);
    },
    [clearUnreadRoomStatus],
  );

  const markLiveRoomTurnStarted = useCallback(
    (roomId: string, startedAt?: number) => {
      if (!roomId) return;
      const ts = typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0
        ? startedAt
        : Date.now();
      setLiveRoomStartedAt((prev) => {
        if (prev[roomId] === ts) return prev;
        return { ...prev, [roomId]: ts };
      });
    },
    [],
  );

  const clearLiveRoomTurnStatus = useCallback((roomId: string) => {
    if (!roomId) return;
    roomLiveTurnCacheRef.current.delete(roomId);
    setLiveRoomTurnStatuses((prev) => {
      if (!(roomId in prev)) return prev;
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
    setLiveRoomStartedAt((prev) => {
      if (!(roomId in prev)) return prev;
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
    setBackgroundRunningRoomIds((prev) =>
      prev.includes(roomId) ? prev.filter((id) => id !== roomId) : prev,
    );
  }, []);

  const clearStopFallbackTimer = useCallback(() => {
    if (stopFallbackTimerRef.current !== null) {
      window.clearTimeout(stopFallbackTimerRef.current);
      stopFallbackTimerRef.current = null;
    }
  }, []);

  const selectedRoom = useMemo(
    () => rooms.find((r) => r.id === activeRoomId) || null,
    [rooms, activeRoomId],
  );

  const pickFirstVisibleRoom = useCallback((allRooms: VirtualRoom[], excludeId?: string) => {
    const activeGroups = allRooms.filter((r) => r.kind === "group" && !r.archived);
    const groupIds = new Set(activeGroups.map((r) => r.id));
    const activeGroupMemberIds = new Set<string>();
    for (const g of activeGroups) {
      for (const p of g.personas) activeGroupMemberIds.add(p.id);
    }
    return (
      allRooms.find((r) => {
        if (r.id === excludeId || r.archived) return false;
        if (r.kind === "direct" && r.parentGroupId && groupIds.has(r.parentGroupId)) return false;
        if (r.kind === "direct") {
          const primary = r.personas.find((p) => p.id === r.primaryPersonaId) || r.personas[0];
          const isBackgroundGroupRole =
            Boolean(primary) &&
            (primary!.id.startsWith("persona_host_") ||
              (primary!.systemPrompt || "").includes("<!-- tedcub:squad-delegate -->"));
          if (isBackgroundGroupRole && primary!.inContacts !== true) {
            if (activeGroupMemberIds.has(primary!.id) || !r.userInitiatedDirect) {
              return false;
            }
          }
        }
        return true;
      }) || null
    );
  }, []);

  const refreshAll = useCallback(
    async (options?: { retryDelaysMs?: readonly number[]; signal?: AbortSignal }) => {
      const r = await loadBootstrapCriticalAndSecondary(
        {
          listRooms: (signal) => api.listRooms(signal),
          health: (signal) => api.health(signal),
          listTrails: (signal) => api.listTrails(signal),
          getHub: (signal) => api.getHub(signal),
          listTraces: (signal) => api.listTraces(signal),
        },
        {
          onHealth: (h) => {
            setHealth(h);
            setLiveTrafficLight(h.trafficLight);
          },
          onTrails: (tr) => {
            setTrails(tr.trails);
          },
          onHub: (hubRes) => {
            setHub(hubRes.hub);
          },
          onTraces: (trRes) => {
            setTraces(trRes.traces);
          },
          onRooms: (roomsRes) => {
            reconcileFreshRoomList(roomsRes.rooms);
            setPersonas(roomsRes.personas);
            setRoomsLoadStatus("loaded");
            setRoomsLoadError(null);
          },
        },
        {
          retryDelaysMs: options?.retryDelaysMs ?? [],
          signal: options?.signal,
        },
      );
      return { rooms: r.rooms, personas: r.personas };
    },
    [reconcileFreshRoomList],
  );

  const refreshSopStatus = useCallback(async () => {
    try {
      const [h, hubRes] = await Promise.all([api.health(), api.getHub()]);
      setHealth(h);
      setLiveTrafficLight(h.trafficLight);
      setHub(hubRes.hub);
    } catch {
      // ignore transient refresh failure
    }
  }, []);

  const handleLoadSettingsTabData = useCallback(
    (tab: SettingsTabId) => {
      if (tab === "dashboard") {
        void refreshSopStatus();
        api
          .listTraces()
          .then((r) => setTraces(r.traces))
          .catch(() => {});
      }
    },
    [refreshSopStatus],
  );

  const openSettingsWindow = useCallback(
    (requestedTab: LegacySettingsTabId = "general") => {
      const { tab, dashboardSubTab } = normalizeSettingsTab(requestedTab);
      if (dashboardSubTab) {
        setSettingsSubTabs((prev) => ({ ...prev, dashboard: dashboardSubTab }));
      }
      setSettingsTab(tab);
      setShowSettingsWindow(true);
      handleLoadSettingsTabData(tab);
    },
    [handleLoadSettingsTabData],
  );

  const appendSystemNotice = useCallback(
    (content: string, roomId?: string, dedupKey?: string) => {
      const clean = content.trim();
      if (!clean) return;
      if (dedupKey) {
        if (notifiedNoticeKeysRef.current.has(dedupKey)) return;
        notifiedNoticeKeysRef.current.add(dedupKey);
        if (notifiedNoticeKeysRef.current.size > 120) {
          const oldest = notifiedNoticeKeysRef.current.values().next().value;
          if (oldest) notifiedNoticeKeysRef.current.delete(oldest);
        }
      }
      const targetRoomId = roomId ?? (draftModeRef.current ? "" : activeRoomIdRef.current);
      if (!targetRoomId) {
        setDraftNotices((prev) =>
          prev[prev.length - 1] === clean ? prev : [...prev.slice(-2), clean],
        );
        return;
      }
      const existing = pendingRoomNoticesRef.current[targetRoomId] || [];
      const lastPending = existing[existing.length - 1];
      if (
        lastPending &&
        lastPending.content === clean &&
        Date.now() - Date.parse(lastPending.createdAt) < 3_000
      ) {
        return;
      }
      const noticeMsg: ChatMessage = {
        id: `notice_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        segmentId: "seg_notice",
        role: "system",
        content: clean,
        createdAt: new Date().toISOString(),
        estimatedTokens: 0,
        meta: { kind: "client_notice" },
      };
      pendingRoomNoticesRef.current[targetRoomId] = [...existing.slice(-2), noticeMsg];
      if (!draftModeRef.current && activeRoomIdRef.current === targetRoomId) {
        setMessages((prev) => [...prev, noticeMsg]);
      }
    },
    [],
  );

  const applyLlmSwitchedEvent = useCallback((ev: LlmSwitchedEvent) => {
    if (!ev.temporary) {
      if (ev.room) {
        upsertFreshRoom(ev.room);
      } else if (ev.roomId) {
        setRooms((prev) =>
          prev.map((r) =>
            r.id === ev.roomId
              ? { ...r, preferredLlm: { ...r.preferredLlm, mode: ev.mode, model: ev.model } }
              : r,
          ),
        );
      }
    }
    setHealth((prev) => {
      if (!prev) return prev;
      if (ev.temporary) {
        // Temporary single-turn failover: refresh channelHealth & modules WITHOUT overwriting primary mode/model
        if (!ev.llm && !ev.modules) return prev;
        return {
          ...prev,
          llm: ev.llm
            ? {
                ...ev.llm,
                mode: prev.llm.mode,
                model: prev.llm.model,
              }
            : prev.llm,
          modules: ev.modules ?? prev.modules,
        };
      }
      if (ev.llm || ev.modules) {
        return {
          ...prev,
          llm: ev.llm ?? prev.llm,
          modules: ev.modules ?? prev.modules,
        };
      }
      if (
        prev.llm.mode === ev.previousMode &&
        (!ev.previousModel || prev.llm.model === ev.previousModel)
      ) {
        return {
          ...prev,
          llm: {
            ...prev.llm,
            mode: ev.mode,
            model: ev.model,
          },
        };
      }
      return prev;
    });
  }, [upsertFreshRoom]);

  const handleQuickSelectModel = useCallback(
    async (modelId: string, mode?: LlmProviderMode, effort?: string | null) => {
      if (!health) return;
      const targetRoomId = !draftMode && activeRoomId ? activeRoomId : undefined;
      const activeRoom = targetRoomId ? rooms.find((r) => r.id === targetRoomId) : undefined;
      const targetMode: LlmProviderMode =
        mode ||
        (activeRoom?.preferredLlm?.mode as LlmProviderMode | undefined) ||
        health.llm.mode;
      try {
        const res = await api.updateLlmConfig({
          mode: targetMode,
          model: modelId,
          roomId: targetRoomId,
          ...(effort !== undefined ? { effort } : {}),
        });
        if (res.warning) {
          appendSystemNotice(`切换模型提示：${res.warning}`);
        }
        setHealth((prev) =>
          prev
            ? {
                ...prev,
                llm: res.llm,
                modules: res.modules ?? prev.modules,
                providers: res.providers ?? prev.providers,
              }
            : prev,
        );
        if (res.room) {
          upsertFreshRoom(res.room);
        }
      } catch (err) {
        appendSystemNotice(`切换模型失败：${(err as Error).message}`);
      }
    },
    [health, draftMode, activeRoomId, rooms, appendSystemNotice],
  );

  const handleQuickSelectAuthPreset = useCallback(
    async (preset: PermissionProfilePreset) => {
      if (draftMode || !activeRoomId) {
        setDraftAuthPreset(preset);
        return;
      }
      try {
        const res = await api.updateRoomAuth(activeRoomId, { preset });
        if (res.room) {
          upsertFreshRoom(res.room);
        }
      } catch (err) {
        appendSystemNotice(`切换本聊天权限失败：${(err as Error).message}`, activeRoomId);
      }
    },
    [draftMode, activeRoomId, appendSystemNotice],
  );

  const invalidateRoomMessagesCache = useCallback((roomId?: string | null) => {
    if (!roomId) return;
    roomMessagesCacheRef.current.delete(roomId);
  }, []);

  const cacheRoomSegmentWindow = useCallback((roomId: string, seg: SegmentResponse) => {
    if (seg.nextSegmentId) return;
    const cache = roomMessagesCacheRef.current;
    cache.delete(roomId);
    cache.set(roomId, seg);
    if (cache.size > 24) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
  }, []);

  const syncSegmentPaginationState = useCallback(
    (roomId: string, seg: SegmentResponse, topicSummary?: string) => {
      const isHistoricalSegment = Boolean(seg.nextSegmentId);
      setViewingSegmentRoomId(roomId);
      setOldestPrevSegId(seg.previousSegmentId);
      setHasMoreOlderMessages(Boolean(seg.hasMoreOlder));
      setOlderCursor(
        seg.hasMoreOlder && seg.nextBeforeTs != null
          ? { beforeTs: seg.nextBeforeTs, beforeId: seg.nextBeforeId ?? null }
          : null,
      );
      setNextSegId(seg.nextSegmentId);
      setViewingSegmentId(isHistoricalSegment ? seg.segmentId : null);
      setViewingSegmentTopic(isHistoricalSegment ? topicSummary : undefined);
    },
    [],
  );

  const clearLastRewindForRoom = useCallback((roomId?: string | null) => {
    if (!roomId) return;
    setLastRewindByRoom((prev) => {
      if (!prev[roomId]) return prev;
      const copy = { ...prev };
      delete copy[roomId];
      return copy;
    });
  }, []);

  const loadRoomMessages = useCallback(
    async (
      roomId: string,
      segmentId?: string,
      topicSummary?: string,
    ): Promise<SegmentResponse | null> => {
      const seq = ++loadSeqRef.current;

      const applySegment = (seg: SegmentResponse, skipIfSame = false) => {
        // Guard against background room refreshes overwriting a different currently-viewed room
        if (draftModeRef.current || activeRoomIdRef.current !== roomId) {
          return;
        }
        const pendingNotices = !segmentId ? pendingRoomNoticesRef.current[roomId] || [] : [];
        const baseList =
          pendingNotices.length > 0 ? [...seg.messages, ...pendingNotices] : seg.messages;
        setMessagesRoomId(roomId);
        setMessages((prev) => {
          // Preserve any in-flight optimistic user bubble if server segment doesn't contain it yet
          let nextList = baseList;
          if (!segmentId && activeTurnRoomIdRef.current === roomId) {
            const optimisticUsers = prev.filter(
              (m) =>
                m.role === "user" &&
                (m.id.startsWith("temp_") || m.id.startsWith("reattach_temp_")),
            );
            if (optimisticUsers.length > 0) {
              const tailServerTexts = new Set(
                baseList
                  .slice(-4)
                  .filter((m) => m.role === "user")
                  .map((m) => m.content.trim()),
              );
              const missingOptimistic = optimisticUsers.filter(
                (opt) => !tailServerTexts.has(opt.content.trim()),
              );
              if (missingOptimistic.length > 0) {
                nextList = [...baseList, ...missingOptimistic];
              }
            }
          }
          if (
            skipIfSame &&
            prev.length === nextList.length &&
            prev.every(
              (m, i) =>
                m.id === nextList[i]?.id &&
                m.content === nextList[i]?.content &&
                m.createdAt === nextList[i]?.createdAt &&
                m.meta?.aborted === nextList[i]?.meta?.aborted,
            )
          ) {
            return prev;
          }
          return nextList;
        });
        syncSegmentPaginationState(roomId, seg, topicSummary);
      };

      // Instant 0ms hydration from in-memory LRU cache when switching back to a visited room
      let hydratedFromCache = false;
      const prevCached = !segmentId ? roomMessagesCacheRef.current.get(roomId) : undefined;
      if (prevCached) {
        hydratedFromCache = true;
        applySegment(prevCached, true);
      }

      const freshSeg = await api.getMessages(roomId, segmentId, { limit: 50 });
      let effectiveSeg = freshSeg;
      // Preserve already-loaded older messages for the same room so reading anchors above the
      // latest 50-item window never vanish during background refresh or room re-entry
      if (!segmentId && prevCached && freshSeg.messages.length > 0 && prevCached.messages.length > freshSeg.messages.length) {
        const firstNewId = freshSeg.messages[0]?.id;
        const overlapIdx = firstNewId ? prevCached.messages.findIndex((m) => m.id === firstNewId) : -1;
        if (overlapIdx > 0) {
          const incomingIds = new Set(freshSeg.messages.map((m) => m.id));
          const olderPrefix = prevCached.messages
            .slice(0, overlapIdx)
            .filter((m) => !incomingIds.has(m.id));
          if (olderPrefix.length > 0) {
            effectiveSeg = {
              ...freshSeg,
              messages: [...olderPrefix, ...freshSeg.messages],
              hasMoreOlder: prevCached.hasMoreOlder,
              nextBeforeTs: prevCached.nextBeforeTs,
              nextBeforeId: prevCached.nextBeforeId,
              previousSegmentId: prevCached.previousSegmentId,
            };
          }
        }
      }
      if (!segmentId) {
        cacheRoomSegmentWindow(roomId, effectiveSeg);
      }
      if (seq !== loadSeqRef.current) return null;
      applySegment(effectiveSeg, hydratedFromCache);
      if (!segmentId) {
        bumpRoomFreshVersion(roomId);
      }
      return effectiveSeg;
    },
    [cacheRoomSegmentWindow, syncSegmentPaginationState, bumpRoomFreshVersion],
  );

  // Connect global backend-authoritative Squad Pipeline SSE (100% refresh-decoupled)
  useEffect(() => {
    if (!lanReady) return;
    return connectSquadBackendSync({
      onHydrated: ({ liveFlows }) => {
        const prevLiveIds = prevSquadLiveGroupIdsRef.current;
        const nextLiveIds = new Set(Object.keys(liveFlows));
        prevSquadLiveGroupIdsRef.current = nextLiveIds;
        setLiveSquadFlowsByGroup(liveFlows);
        const rid = draftModeRef.current ? "" : activeRoomIdRef.current;
        setPausedSquadRecord(rid ? getPausedSquadRecordForRoom(rid) : null);
        if (
          rid &&
          prevLiveIds.has(rid) &&
          !nextLiveIds.has(rid) &&
          activeRailRef.current === "chats" &&
          !nextSegIdRef.current
        ) {
          invalidateRoomMessagesCache(rid);
          void loadRoomMessages(rid).catch(() => {});
        }
      },
      onRoomUpdated: (updatedRoom) => {
        latestUiActionsRef.current.applyExternalRoomUpdated(updatedRoom);
      },
      onGroupMessagesUpdated: (groupRoomId) => {
        invalidateRoomMessagesCache(groupRoomId);
        if (
          activeRailRef.current === "chats" &&
          !draftModeRef.current &&
          activeRoomIdRef.current === groupRoomId &&
          !nextSegIdRef.current
        ) {
          void loadRoomMessages(groupRoomId).catch(() => {});
        }
      },
      onNotice: (message, roomId) => {
        appendSystemNotice(message, roomId);
      },
    });
  }, [lanReady, invalidateRoomMessagesCache, loadRoomMessages, appendSystemNotice]);

  const refreshWorkflowRunsStrict = useCallback(async () => {
    const res = await api.listWorkflowRuns();
    if (Array.isArray(res.runs)) {
      setWorkflowRuns((prev) => mergeWorkflowRunsSnapshotByRevision(prev, res.runs));
    }
  }, []);

  const refreshWorkflowRuns = useCallback(async () => {
    try {
      await refreshWorkflowRunsStrict();
    } catch {
      // ignore transient network errors
    }
  }, [refreshWorkflowRunsStrict]);

  const workflowRailIndicator = useMemo(
    () => computeWorkflowRailIndicator(workflowRuns),
    [workflowRuns],
  );

  // Subscribe to backend-authoritative Multi-Stage Workflow Runner SSE
  useEffect(() => {
    if (!lanReady) return;
    void refreshWorkflowRuns();
    return api.subscribeWorkflowEvents({
      onEvent: (ev) => {
        if (ev.type === "workflow_snapshot") {
          setWorkflowRuns((prev) => mergeWorkflowRunsSnapshotByRevision(prev, ev.runs));
          return;
        }
        if (ev.type === "workflow_run_updated") {
          setWorkflowRuns((prev) => mergeWorkflowRunByRevision(prev, ev.run));
          return;
        }
        if (ev.type === "workflow_delivery_updated") {
          let refreshScheduled = false;
          setWorkflowRuns((prev) => {
            const merged = mergeWorkflowDeliveryEventByRevision(prev, ev);
            if (merged.needsRefresh && !refreshScheduled) {
              refreshScheduled = true;
              queueMicrotask(() => {
                void refreshWorkflowRuns();
              });
            }
            return merged.runs;
          });
          return;
        }
        if (ev.type === "workflow_stage_live") {
          const liveKey = `${ev.runId}:${ev.stage}`;
          setWorkflowLiveStageByKey((prev) => ({
            ...prev,
            [liveKey]: mergeWorkflowStageLivePatch(prev[liveKey], {
              runId: ev.runId,
              stage: ev.stage,
              subRoomId: ev.subRoomId,
              status: ev.status,
              liveText: ev.liveText,
              activeStepTitle: ev.activeStepTitle,
              startedAt: ev.startedAt,
            }),
          }));
          return;
        }
        if (
          ev.type === "workflow_gate_opened" ||
          ev.type === "workflow_gate_resolved" ||
          ev.type === "workflow_review_recorded" ||
          ev.type === "workflow_terminal"
        ) {
          void refreshWorkflowRuns();
        }
      },
    });
  }, [lanReady, refreshWorkflowRuns]);

  // Sync unified squad pipeline live snapshots & paused micro-control state
  useEffect(() => {
    const syncPausedForCurrent = () => {
      const rid = draftModeRef.current ? "" : activeRoomIdRef.current;
      setPausedSquadRecord(rid ? getPausedSquadRecordForRoom(rid) : null);
    };

    syncPausedForCurrent();
    const allLive = getAllSquadLiveFlows();
    if (Object.keys(allLive).length > 0) {
      setLiveSquadFlowsByGroup((prev) => ({ ...prev, ...allLive }));
    }
    if (!draftMode && activeRoomId) {
      const existingLive = getSquadLiveFlow(activeRoomId);
      if (existingLive) {
        setLiveSquadFlowsByGroup((prev) => ({ ...prev, [activeRoomId]: existingLive }));
      }
    }

    const unsubLive = subscribeSquadLiveFlow(({ groupRoomId, snapshot }) => {
      setLiveSquadFlowsByGroup((prev) => {
        if (!snapshot) {
          if (!(groupRoomId in prev)) return prev;
          const copy = { ...prev };
          delete copy[groupRoomId];
          return copy;
        }
        return { ...prev, [groupRoomId]: snapshot };
      });
    });

    const unsubProgress = subscribeSquadProgress(() => {
      syncPausedForCurrent();
    });

    return () => {
      unsubLive();
      unsubProgress();
    };
  }, [activeRoomId, draftMode]);

  const checkLanGate = useCallback(async () => {
    if (isLocalHostOrigin) return;
    const url = new URL(window.location.href);
    const pairToken = url.searchParams.get("pair")?.trim() || "";
    let pairError: string | null = null;

    if (pairToken) {
      setLanGate((prev) => ({ ...prev, pairing: true, errorMessage: null }));
      url.searchParams.delete("pair");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      try {
        await api.loginLan({ pairToken });
      } catch (err) {
        pairError = err instanceof Error ? err.message : String(err);
      }
    }

    try {
      const status = await api.getLanStatus();
      setLanGate({
        checked: true,
        enabled: status.enabled,
        authenticated: status.isLoopback || status.authenticated,
        isLoopback: status.isLoopback,
        pairing: false,
        errorMessage: pairError,
      });
    } catch (err) {
      setLanGate({
        checked: true,
        enabled: false,
        authenticated: false,
        isLoopback: false,
        pairing: false,
        errorMessage: pairError || (err instanceof Error ? err.message : String(err)),
      });
    }
  }, [isLocalHostOrigin]);

  useEffect(() => {
    void checkLanGate();
  }, [checkLanGate]);

  useEffect(() => {
    const onAuthRequired = () => {
      if (isLocalHostOrigin) return;
      setLanGate((prev) => ({
        ...prev,
        checked: true,
        authenticated: false,
        isLoopback: false,
        pairing: false,
      }));
    };
    window.addEventListener("tedcub:lan-auth-required", onAuthRequired);
    return () => window.removeEventListener("tedcub:lan-auth-required", onAuthRequired);
  }, [isLocalHostOrigin]);

  const handleSubmitLanPasscode = useCallback(
    async (passcode: string) => {
      try {
        await api.loginLan({ passcode });
        await checkLanGate();
      } catch (err) {
        setLanGate((prev) => ({
          ...prev,
          errorMessage: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    [checkLanGate],
  );

  useEffect(() => {
    if (!lanReady || (!booting && roomsLoadStatus !== "loading")) {
      setSlowBoot(false);
      return;
    }
    const timer = window.setTimeout(() => setSlowBoot(true), 3000);
    return () => window.clearTimeout(timer);
  }, [lanReady, booting, roomsLoadStatus]);

  const runBootstrap = useCallback(
    async (options?: { isRetry?: boolean }) => {
      bootAbortRef.current?.abort();
      const controller = new AbortController();
      bootAbortRef.current = controller;
      const { signal } = controller;

      setRoomsLoadStatus("loading");
      setRoomsLoadError(null);
      if (options?.isRetry) {
        setRetryingRooms(true);
      }

      type ActiveTurnsPayload = {
        runningRoomIds: string[];
        recentlyFinishedRoomIds?: string[];
        statuses?: Array<{ roomId: string; status: string; startedAt?: number; runId?: string }>;
      };
      const emptyTurns: ActiveTurnsPayload = {
        runningRoomIds: [],
        recentlyFinishedRoomIds: [],
        statuses: [],
      };

      const applyActiveTurns = (activeTurns: ActiveTurnsPayload) => {
        if (signal.aborted || globalTurnSseSnapshotReceivedRef.current) return;
        setBackgroundRunningRoomIds(activeTurns.runningRoomIds);
        if (activeTurns.statuses && activeTurns.statuses.length > 0) {
          const initialLive: Record<string, LiveRoomTurnStatus> = {};
          const initialStartedAt: Record<string, number> = {};
          for (const item of activeTurns.statuses) {
            initialLive[item.roomId] =
              item.status === "waiting_approval" ? "waiting_approval" : "typing";
            if (typeof item.startedAt === "number" && Number.isFinite(item.startedAt)) {
              initialStartedAt[item.roomId] = item.startedAt;
            }
            if (item.runId) {
              liveRoomRunIdsRef.current[item.roomId] = item.runId;
            }
          }
          liveRoomTurnStatusesRef.current = initialLive;
          setLiveRoomTurnStatuses(initialLive);
          if (Object.keys(initialStartedAt).length > 0) {
            setLiveRoomStartedAt(initialStartedAt);
          }
        }
      };

      const activeTurnsPromise = api
        .listActiveTurns()
        .then((res) => {
          applyActiveTurns(res);
          return res;
        })
        .catch(() => emptyTurns);

      try {
        const { rooms: loadedRooms, personas: loadedPersonas } = await refreshAll({
          retryDelaysMs: DEFAULT_ROOMS_RETRY_DELAYS_MS,
          signal,
        });
        if (signal.aborted) return;

        // Wait briefly for activeTurns if already nearly ready, without ever blocking slow networks.
        const activeTurns = await Promise.race([
          activeTurnsPromise,
          new Promise<typeof emptyTurns>((resolve) =>
            window.setTimeout(() => resolve(emptyTurns), 1500),
          ),
        ]);
        if (signal.aborted) return;

        applyActiveTurns(activeTurns);
        const persisted = initialWorkspaceRef.current;

        // Restore persona profile modal if it was open before refresh
        const pendingPersonaId = pendingProfilePersonaIdRef.current;
        pendingProfilePersonaIdRef.current = null;
        if (pendingPersonaId) {
          const matchedPersona = loadedPersonas.find((p) => p.id === pendingPersonaId) || null;
          setProfilePersona(matchedPersona);
        }

        // If the user already manually navigated while initial boot was in flight, respect their action
        if (!userNavigatedDuringBootRef.current) {
          const runningRoom =
            activeTurns.runningRoomIds.length > 0
              ? loadedRooms.find((r) => r.id === activeTurns.runningRoomIds[0] && !r.archived)
              : null;

          if (persisted) {
            if (persisted.stage.kind === "draft") {
              setDraftMode(true);
              setActiveRoomId("");
              loadComposerDraftForKey(DRAFT_FALLBACK_KEY);
              setShowSummaryBaton(false);
              setShowSearch(false);
            } else {
              const savedRoomId = persisted.stage.roomId;
              const savedRoom = loadedRooms.find(
                (r) => r.id === savedRoomId && !r.archived,
              );
              if (savedRoom) {
                setActiveRoomId(savedRoom.id);
                setDraftMode(false);
                loadComposerDraftForKey(savedRoom.id);
              } else {
                // Saved room was deleted/archived externally — fall back cleanly
                pendingSegmentRestoreRef.current = null;
                setShowSummaryBaton(false);
                setShowSearch(false);
                const fallback = runningRoom || pickFirstVisibleRoom(loadedRooms);
                if (fallback) {
                  setActiveRoomId(fallback.id);
                  setDraftMode(false);
                  loadComposerDraftForKey(fallback.id);
                } else {
                  setActiveRoomId("");
                  setDraftMode(true);
                  loadComposerDraftForKey(DRAFT_FALLBACK_KEY);
                }
              }
            }
          } else {
            // First boot (or migration from legacy last-room storage key)
            const legacyRoomId = readStorage(LEGACY_LAST_ROOM_STORAGE_KEY);
            const legacyRoom = legacyRoomId
              ? loadedRooms.find((r) => r.id === legacyRoomId && !r.archived)
              : null;
            const target = legacyRoom || runningRoom || pickFirstVisibleRoom(loadedRooms);
            if (target) {
              setActiveRoomId(target.id);
              setDraftMode(false);
              loadComposerDraftForKey(target.id);
            } else {
              setActiveRoomId("");
              setDraftMode(true);
              loadComposerDraftForKey(DRAFT_FALLBACK_KEY);
            }
          }
        }

        workspaceHydratedRef.current = true;
        setBooting(false);
        setRetryingRooms(false);

        const currentActiveRoomId = !draftModeRef.current ? activeRoomIdRef.current : "";
        const finishedDuringBoot = new Set<string>(activeTurns.recentlyFinishedRoomIds || []);
        if (globalTurnSseSnapshotReceivedRef.current) {
          for (const rid of activeTurns.runningRoomIds) {
            if (!(rid in liveRoomTurnStatusesRef.current)) {
              finishedDuringBoot.add(rid);
            }
          }
        }
        if (
          currentActiveRoomId &&
          finishedDuringBoot.has(currentActiveRoomId) &&
          !nextSegIdRef.current &&
          (activeTurnRoomIdRef.current !== currentActiveRoomId ||
            !activeStreamAbortRef.current ||
            activeStreamAbortRef.current.signal.aborted)
        ) {
          invalidateRoomMessagesCache(currentActiveRoomId);
          void loadRoomMessages(currentActiveRoomId).catch(() => {});
        }
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return;
        console.error(err);
        setRoomsLoadStatus("error");
        setRoomsLoadError(err instanceof Error ? err.message : String(err));
        workspaceHydratedRef.current = true;
        setBooting(false);
        setRetryingRooms(false);
      }
    },
    [refreshAll, pickFirstVisibleRoom],
  );

  const handleRetryLoadRooms = useCallback(() => {
    void runBootstrap({ isRetry: true });
  }, [runBootstrap]);

  useEffect(() => {
    if (!lanReady) return;
    void runBootstrap();
    return () => {
      bootAbortRef.current?.abort();
    };
  }, [lanReady, runBootstrap]);

  // Keep schedule indicator (today / expired-unread / none) & live room wait states in sync
  useEffect(() => {
    if (!lanReady || !uiPlugins.scheduler) {
      setScheduledTasks([]);
      setScheduleIndicator(null);
      return;
    }
    let cancelled = false;
    const syncSchedules = () => {
      api
        .listSchedules()
        .then((res) => {
          if (!cancelled) {
            setScheduledTasks(res.tasks);
            setScheduleIndicator(computeScheduleIndicator(res.tasks));
          }
        })
        .catch(() => {});
    };
    syncSchedules();
    const timer = window.setInterval(syncSchedules, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [lanReady, uiPlugins.scheduler, scheduleRefreshSeq]);

  // Global real-time room turn status state machine subscription (zero-polling SSE)
  useEffect(() => {
    if (!lanReady) return;
    return api.subscribeGlobalTurnEvents({
      onSchedulerUpdated: () => {
        setScheduleRefreshSeq((n) => n + 1);
      },
      onSchedulerTriggered: (ev) => {
        // Optimistically clear completed programmatic wait tasks so capsules vanish immediately
        setScheduledTasks((prev) =>
          prev.filter((t) => !(t.id === ev.taskId && isProgrammaticWaitTask(t))),
        );
        setScheduleRefreshSeq((n) => n + 1);
        playNotificationSlotSound("scheduleTrigger", soundPrefsRef.current);
        api
          .listRooms()
          .then((res) => reconcileFreshRoomList(res.rooms))
          .catch(() => {});

        const isViewingNow =
          activeRailRef.current === "chats" &&
          !draftModeRef.current &&
          activeRoomIdRef.current === ev.roomId;

        if (ev.mode === "notify") {
          if (isViewingNow && !nextSegIdRef.current) {
            void loadRoomMessages(ev.roomId).catch(() => {});
          }
          markUnreadRoomStatus(ev.roomId, "awaiting_reply");
        }
      },
      onSnapshot: ({ runningRoomIds, recentlyFinishedRoomIds, statuses }) => {
        globalTurnSseSnapshotReceivedRef.current = true;
        setBackgroundRunningRoomIds(runningRoomIds);
        const next: Record<string, LiveRoomTurnStatus> = {};
        const nextRunIds: Record<string, string> = {};
        const nextStartedAt: Record<string, number> = {};
        for (const id of runningRoomIds) {
          next[id] = "typing";
        }
        for (const item of statuses) {
          next[item.roomId] =
            item.status === "waiting_approval" ? "waiting_approval" : "typing";
          if (typeof item.startedAt === "number" && Number.isFinite(item.startedAt)) {
            nextStartedAt[item.roomId] = item.startedAt;
          }
          if (item.runId) {
            nextRunIds[item.roomId] = item.runId;
          }
        }
        // Reconcile any room that finished while SSE was temporarily disconnected
        // or right during page refresh before SSE/REST completed.
        const prev = liveRoomTurnStatusesRef.current;
        const finishedRoomsToMark: string[] = [];
        const finishedViewingRooms: string[] = [];
        const candidateFinished = new Set<string>(Object.keys(prev));
        if (Array.isArray(recentlyFinishedRoomIds)) {
          for (const rid of recentlyFinishedRoomIds) {
            candidateFinished.add(rid);
          }
        }
        for (const prevRoomId of candidateFinished) {
          if (!(prevRoomId in next)) {
            const isViewing =
              activeRailRef.current === "chats" &&
              !draftModeRef.current &&
              activeRoomIdRef.current === prevRoomId;
            if (prevRoomId in prev) {
              finishedRoomsToMark.push(prevRoomId);
            }
            if (
              isViewing &&
              !nextSegIdRef.current &&
              (activeTurnRoomIdRef.current !== prevRoomId ||
                !activeStreamAbortRef.current ||
                activeStreamAbortRef.current.signal.aborted)
            ) {
              finishedViewingRooms.push(prevRoomId);
            }
          }
        }
        liveRoomTurnStatusesRef.current = next;
        liveRoomRunIdsRef.current = nextRunIds;
        setLiveRoomTurnStatuses(next);
        setLiveRoomStartedAt(nextStartedAt);
        if (finishedRoomsToMark.length > 0 || finishedViewingRooms.length > 0) {
          for (const rid of finishedRoomsToMark) {
            markUnreadRoomStatus(rid, "awaiting_reply");
          }
          for (const rid of finishedViewingRooms) {
            invalidateRoomMessagesCache(rid);
            void loadRoomMessages(rid).catch(() => {});
          }
          api
            .listRooms()
            .then((res) => reconcileFreshRoomList(res.rooms))
            .catch(() => {});
        }
      },
      onPluginOpenPane: (ev) => {
        if (ev.pluginId === IOS_SIMULATOR_PLUGIN_ID) {
          latestUiActionsRef.current.handleOpenIosSimulator?.();
        }
      },
      onRoomUpdated: (updatedRoom) => {
        latestUiActionsRef.current.applyExternalRoomUpdated(updatedRoom);
      },
      onRoomDeleted: (roomId) => {
        latestUiActionsRef.current.applyExternalRoomDeleted(roomId);
      },
      onRoomMessagesUpdated: ({ roomId, room }) => {
        if (room) {
          latestUiActionsRef.current.applyExternalRoomUpdated(room);
        }
        invalidateRoomMessagesCache(roomId);
        const isViewingNow =
          activeRailRef.current === "chats" &&
          !draftModeRef.current &&
          activeRoomIdRef.current === roomId;
        if (isViewingNow && !nextSegIdRef.current) {
          void loadRoomMessages(roomId).catch(() => {});
        }
      },
      onPendingApprovalsSnapshot: (pending) => {
        setGlobalPendingApprovals(pending);
      },
      onPermissionRequest: (request) => {
        setGlobalPendingApprovals((prev) => {
          const idx = prev.findIndex((p) => p.requestId === request.requestId);
          if (idx >= 0) {
            const copy = prev.slice();
            copy[idx] = request;
            return copy;
          }
          return [...prev, request];
        });
      },
      onPermissionResolved: ({ requestId }) => {
        setGlobalPendingApprovals((prev) => prev.filter((p) => p.requestId !== requestId));
        setPendingApprovals((prev) => prev.filter((p) => p.requestId !== requestId));
      },
      onTrafficLightUpdated: (snapshot) => {
        setLiveTrafficLight(snapshot);
      },
      onStatus: (ev) => {
        if (ev.status === "completed" || ev.status === "error" || ev.status === "aborted") {
          notifyQuotaTurnFinished();
        }
        if (!ev.room && ev.contextTelemetry && typeof ev.contextTelemetry === "object") {
          const telemetry = ev.contextTelemetry;
          setRooms((prev) =>
            prev.map((r) =>
              r.id === ev.roomId ? ({ ...r, contextTelemetry: telemetry } as VirtualRoom) : r,
            ),
          );
        }
        if (ev.room) {
          const updatedRoom = ev.room;
          upsertFreshRoom(updatedRoom);
          if (updatedRoom.personas.length > 0) {
            setPersonas((prev) => {
              const byId = new Map(prev.map((p) => [p.id, p]));
              for (const p of updatedRoom.personas) byId.set(p.id, p);
              return Array.from(byId.values());
            });
          }
        }

        const isViewingNow =
          activeRailRef.current === "chats" &&
          !draftModeRef.current &&
          activeRoomIdRef.current === ev.roomId;

        if (ev.status === "running" || ev.status === "waiting_approval") {
          const isNewRun = Boolean(ev.runId && liveRoomRunIdsRef.current[ev.roomId] !== ev.runId);
          if (ev.runId) {
            liveRoomRunIdsRef.current[ev.roomId] = ev.runId;
          }
          const liveState: LiveRoomTurnStatus =
            ev.status === "waiting_approval" ? "waiting_approval" : "typing";
          setLiveRoomTurnStatuses((prev) =>
            prev[ev.roomId] === liveState ? prev : { ...prev, [ev.roomId]: liveState },
          );
          setLiveRoomStartedAt((prev) => {
            const candidateTs =
              ev.status === "waiting_approval"
                ? ev.timestamp
                : typeof ev.startedAt === "number" && Number.isFinite(ev.startedAt)
                  ? ev.startedAt
                  : isNewRun || !(ev.roomId in prev)
                    ? ev.timestamp
                    : prev[ev.roomId];
            const prevTs = prev[ev.roomId] ?? 0;
            const nextTs = Math.max(prevTs, candidateTs);
            return prev[ev.roomId] === nextTs ? prev : { ...prev, [ev.roomId]: nextTs };
          });
          setBackgroundRunningRoomIds((prev) =>
            prev.includes(ev.roomId) ? prev : [...prev, ev.roomId],
          );
          clearUnreadRoomStatus(ev.roomId);
          return;
        }
        // Ignore stale terminal events from a superseded earlier run in the same room
        const latestRunId = liveRoomRunIdsRef.current[ev.roomId];
        if (latestRunId && ev.runId && latestRunId !== ev.runId) {
          return;
        }
        delete liveRoomRunIdsRef.current[ev.roomId];

        // Terminal status: completed / aborted / error
        clearLiveRoomTurnStatus(ev.roomId);

        const hasForegroundStreamForRoom =
          activeTurnRoomIdRef.current === ev.roomId &&
          Boolean(activeStreamAbortRef.current);

        if (ev.status === "completed") {
          const completedRoom = ev.room ?? roomsRef.current.find((r) => r.id === ev.roomId);
          if (ev.source !== "schedule" && !completedRoom?.parentGroupId) {
            playNotificationSlotSound("chatDone", soundPrefsRef.current);
          }
          if (isViewingNow && !hasForegroundStreamForRoom && !nextSegIdRef.current) {
            void loadRoomMessages(ev.roomId).catch(() => {});
          }
          if (!ev.runId || !markedTerminalRunIdsRef.current.has(ev.runId)) {
            recordMarkedRunId(ev.runId);
            const nextUnread = resolveTerminalUnreadStatus({
              status: "completed",
              isViewingNow,
            });
            if (nextUnread) markUnreadRoomStatus(ev.roomId, nextUnread);
          }
        } else if (ev.status === "aborted") {
          if (
            isViewingNow &&
            ev.partialSaved &&
            !hasForegroundStreamForRoom &&
            !steerInterruptInProgressRef.current &&
            !nextSegIdRef.current
          ) {
            void loadRoomMessages(ev.roomId).catch(() => {});
          }
          const nextUnread = resolveTerminalUnreadStatus({
            status: "aborted",
            isViewingNow,
            partialSaved: ev.partialSaved,
          });
          if (nextUnread) {
            markUnreadRoomStatus(ev.roomId, nextUnread);
          }
        } else if (ev.status === "error") {
          if (ev.error && !hasForegroundStreamForRoom) {
            appendSystemNotice(
              `生成异常：${ev.error}`,
              ev.roomId,
              ev.runId ? `run_err:${ev.runId}` : undefined,
            );
          }
          if (!ev.runId || !markedTerminalRunIdsRef.current.has(ev.runId)) {
            recordMarkedRunId(ev.runId);
            const nextUnread = resolveTerminalUnreadStatus({
              status: "error",
              isViewingNow,
            });
            if (nextUnread) markUnreadRoomStatus(ev.roomId, nextUnread);
          }
        }
      },
    });
  }, [
    lanReady,
    clearLiveRoomTurnStatus,
    clearUnreadRoomStatus,
    markUnreadRoomStatus,
    recordMarkedRunId,
    appendSystemNotice,
    loadRoomMessages,
  ]);

  useEffect(() => {
    if (!lanReady) return;
    let cancelled = false;
    api
      .getIosSimulatorStatus(false)
      .then((res) => {
        if (!cancelled) setIosSimStatus(res.status);
      })
      .catch(() => {
        // ignore if older backend doesn't expose this plugin route yet
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Clicking/viewing a room immediately clears its "awaiting reply / error" sidebar status back to idle,
  // while capturing a one-shot unread entry signal so ChatStage can anchor to the first unread AI reply head.
  useEffect(() => {
    if (activeRail === "chats" && !draftMode && activeRoomId) {
      if (unreadRoomStatusesRef.current[activeRoomId]) {
        triggerUnreadEntryForRoom(activeRoomId);
      }
      clearUnreadRoomStatus(activeRoomId);
    }
  }, [activeRail, draftMode, activeRoomId, clearUnreadRoomStatus, triggerUnreadEntryForRoom]);

  // Track the latest seen message ID for each viewed room so returning with unread replies
  // anchors cleanly to the first new assistant reply after what the user last saw.
  useEffect(() => {
    if (
      activeRail === "chats" &&
      !draftMode &&
      activeRoomId &&
      messagesRoomId === activeRoomId &&
      messages.length > 0 &&
      !unreadRoomStatusesRef.current[activeRoomId] &&
      !(unreadEntrySignal && unreadEntrySignal.roomId === activeRoomId)
    ) {
      const lastPersistedId = findLastPersistedMessageId(messages);
      if (lastPersistedId) {
        recordRoomLastSeen(activeRoomId, lastPersistedId);
      }
    }
  }, [activeRail, draftMode, activeRoomId, messagesRoomId, messages, unreadEntrySignal]);

  // Listen for native menu shortcut (Cmd+, / Ctrl+,) event to open unified Settings Window
  useEffect(() => {
    const onOpenSettings = (ev: Event) => {
      const requestedTab = (ev as CustomEvent<{ tab?: LegacySettingsTabId }>).detail?.tab;
      openSettingsWindow(requestedTab || "general");
    };
    const onOpenAuth = () => openSettingsWindow("permissions");
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key === ",") {
        ev.preventDefault();
        openSettingsWindow("general");
      }
    };
    window.addEventListener("tedcub:open-settings", onOpenSettings);
    window.addEventListener("tedcub:open-auth-settings", onOpenAuth);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("tedcub:open-settings", onOpenSettings);
      window.removeEventListener("tedcub:open-auth-settings", onOpenAuth);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openSettingsWindow]);

  // Sync software update state globally (for bottom-left Settings dot & About tab badge)
  useEffect(() => {
    let active = true;
    shellBridge
      .getUpdateState?.()
      .then((st) => {
        if (active && st) setAppUpdateState(st);
      })
      .catch(() => {});
    const onUpdateState = (ev: Event) => {
      const detail = (ev as CustomEvent<AppUpdateState>).detail;
      if (detail) setAppUpdateState(detail);
    };
    const onWindowFocus = () => {
      void api
        .health()
        .then((h) => setHealth(h))
        .catch(() => {});
    };
    window.addEventListener("tedcub:update-state", onUpdateState);
    window.addEventListener("tedcub:window-focus", onWindowFocus);
    return () => {
      active = false;
      window.removeEventListener("tedcub:update-state", onUpdateState);
      window.removeEventListener("tedcub:window-focus", onWindowFocus);
    };
  }, []);

  const handleResolveApproval = useCallback(
    async (requestId: string, decision: ApprovalDecision) => {
      try {
        const res = await api.resolvePendingApproval(requestId, decision);
        if (res.room) {
          upsertFreshRoom(res.room);
        }
        setPendingApprovals((prev) => prev.filter((p) => p.requestId !== requestId));
        setGlobalPendingApprovals((prev) => prev.filter((p) => p.requestId !== requestId));
        setLiveSquadFlowsByGroup((prev) => {
          let changed = false;
          const next: Record<string, SquadLiveFlowSnapshot> = {};
          for (const [gid, snap] of Object.entries(prev)) {
            if (snap.pendingApprovals?.some((a) => a.requestId === requestId)) {
              changed = true;
              const remaining = snap.pendingApprovals.filter((a) => a.requestId !== requestId);
              next[gid] = {
                ...snap,
                pendingApprovals: remaining.length > 0 ? remaining : undefined,
              };
            } else {
              next[gid] = snap;
            }
          }
          return changed ? next : prev;
        });
        void refreshSopStatus();
      } catch (err) {
        appendSystemNotice(`处理授权失败：${(err as Error).message}`);
      }
    },
    [refreshSopStatus, appendSystemNotice],
  );

  // Persist the exact current workspace view (main stage, active room/segment or draft,
  // Settings window & tabs/sub-tabs, overlays, and right pane workspace) so refreshing always
  // lands right back on whatever screen the user was last interacting with.
  useEffect(() => {
    if (booting || !workspaceHydratedRef.current) return;
    const isInRoom = !draftMode && Boolean(activeRoomId);
    const pendingSeg =
      isInRoom && pendingSegmentRestoreRef.current?.roomId === activeRoomId
        ? pendingSegmentRestoreRef.current
        : null;
    const hasPinnedHistoricalSegment = Boolean(
      isInRoom && viewingSegmentRoomId === activeRoomId && nextSegId && viewingSegmentId,
    );
    const pinnedSegmentId = hasPinnedHistoricalSegment
      ? viewingSegmentId
      : pendingSeg?.segmentId;
    const pinnedSegmentTopic = hasPinnedHistoricalSegment
      ? viewingSegmentTopic
      : pendingSeg?.segmentTopic;

    savePersistedWorkspaceState({
      version: 1,
      rail: activeRail,
      selectedContact,
      stage: isInRoom
        ? {
            kind: "room",
            roomId: activeRoomId,
            ...(pinnedSegmentId
              ? {
                  segmentId: pinnedSegmentId,
                  segmentTopic: pinnedSegmentTopic,
                }
              : {}),
          }
        : { kind: "draft" },
      settings: {
        open: showSettingsWindow,
        tab: settingsTab,
        subTabs: settingsSubTabs,
      },
      overlays: {
        infoSheet: false,
        summaryBaton: isInRoom && showSummaryBaton,
        historySearch: isInRoom && showSearch,
        profilePersonaId: profilePersona?.id ?? null,
      },
      rightPane: {
        open: rightPaneOpen,
        expanded: rightPaneOpen && rightDrawerExpanded,
        tabs: rightPaneTabs,
        activeTabId: activeRightTabId,
      },
    });
  }, [
    booting,
    activeRail,
    selectedContact,
    draftMode,
    activeRoomId,
    viewingSegmentRoomId,
    nextSegId,
    viewingSegmentId,
    viewingSegmentTopic,
    showSettingsWindow,
    settingsTab,
    settingsSubTabs,
    showSummaryBaton,
    showSearch,
    profilePersona,
    rightPaneOpen,
    rightDrawerExpanded,
    rightPaneTabs,
    activeRightTabId,
  ]);

  // Persist unsent composer draft (text + pasted images/attachments) independently per room/role
  const activeDraftKey = getComposerDraftKey(activeRoomId, draftMode);
  const getCurrentActiveDraftKey = useCallback(
    () => getComposerDraftKey(activeRoomIdRef.current, draftModeRef.current),
    [],
  );
  const loadComposerDraftForKey = useCallback((draftKey: string) => {
    setInputText(readDraftText(draftKey, draftTextMemoryRef.current));
    setAttachments(readDraftAttachments(draftKey, draftAttachmentsMemoryRef.current));
  }, []);
  const setDraftTextForKey = useCallback(
    (draftKey: string, val: string) => {
      writeDraftText(draftKey, val, draftTextMemoryRef.current);
      if (getCurrentActiveDraftKey() === draftKey) {
        setInputText(isSystemSquadDispatchText(val) ? "" : val);
      }
    },
    [getCurrentActiveDraftKey],
  );
  const setDraftAttachmentsForKey = useCallback(
    (
      draftKey: string,
      nextOrUpdater: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[]),
    ) => {
      const prev = readDraftAttachments(draftKey, draftAttachmentsMemoryRef.current);
      const next = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
      writeDraftAttachments(draftKey, next, draftAttachmentsMemoryRef.current);
      if (getCurrentActiveDraftKey() === draftKey) {
        setAttachments(readDraftAttachments(draftKey, draftAttachmentsMemoryRef.current));
      }
    },
    [getCurrentActiveDraftKey],
  );
  const clearComposerDraftForKey = useCallback(
    (draftKey: string) => {
      clearDraftForKey(
        draftKey,
        draftTextMemoryRef.current,
        draftAttachmentsMemoryRef.current,
      );
      if (getCurrentActiveDraftKey() === draftKey) {
        setInputText("");
        setAttachments([]);
      }
    },
    [getCurrentActiveDraftKey],
  );
  const handleInputChange = useCallback(
    (val: string) => {
      if (!draftModeRef.current && activeRoomIdRef.current) {
        acknowledgeRoomUnread(activeRoomIdRef.current);
      }
      setInputText(val);
      writeDraftText(activeDraftKey, val, draftTextMemoryRef.current);
    },
    [activeDraftKey, acknowledgeRoomUnread],
  );
  const handleAttachmentsChange = useCallback(
    (
      nextOrUpdater: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[]),
      targetKey?: string,
    ) => {
      if (!draftModeRef.current && activeRoomIdRef.current) {
        acknowledgeRoomUnread(activeRoomIdRef.current);
      }
      setDraftAttachmentsForKey(targetKey || activeDraftKey, nextOrUpdater);
    },
    [activeDraftKey, setDraftAttachmentsForKey, acknowledgeRoomUnread],
  );

  const finalizeLiveTaskPlan = useCallback(
    (
      roomId: string,
      phase: "completing" | "stopped",
      fallbackSteps?: TaskPlanStep[],
    ) => {
      setLiveTaskPlan((prev) => {
        const sourceSteps =
          prev && (!prev.roomId || prev.roomId === roomId) && prev.steps.length > 0
            ? prev.steps
            : fallbackSteps && fallbackSteps.length > 0
              ? fallbackSteps
              : null;
        if (!sourceSteps) return prev;
        const normalized = sourceSteps.map((s) => {
          if (s.status !== "in_progress") return s;
          return { ...s, status: phase === "completing" ? ("done" as const) : ("failed" as const) };
        });
        return {
          roomId,
          steps: normalized,
          phase,
        };
      });
    },
    [],
  );

  // Effect A: Load room messages on room switch & tear down any previous room's reattach stream
  useEffect(() => {
    if (draftMode || !activeRoomId) {
      reattachAbortRef.current?.abort();
      reattachAbortRef.current = null;
      return;
    }

    if (skipNextLoadRoomIdRef.current === activeRoomId) {
      skipNextLoadRoomIdRef.current = null;
      setMessagesRoomId(activeRoomId);
      return;
    }

    reattachAbortRef.current?.abort();
    reattachAbortRef.current = null;
    const targetRoomId = activeRoomId;
    let cancelled = false;

    void (async () => {
      const pendingSeg =
        pendingSegmentRestoreRef.current?.roomId === targetRoomId
          ? pendingSegmentRestoreRef.current
          : null;
      try {
        if (pendingSeg) {
          const targetRoom = roomsRef.current.find((r) => r.id === targetRoomId);
          const isTargetActiveSeg = Boolean(
            targetRoom && pendingSeg.segmentId === targetRoom.activeSegmentId,
          );
          if (isTargetActiveSeg) {
            // Keep continuous multi-segment window when jumping to the active segment;
            // only fall back to single-segment load if the specific hit is older than the 50-item window.
            const loaded = await loadRoomMessages(targetRoomId);
            if (
              pendingSeg.messageId &&
              loaded &&
              !loaded.messages.some((m) => m.id === pendingSeg.messageId)
            ) {
              await loadRoomMessages(targetRoomId, pendingSeg.segmentId, pendingSeg.segmentTopic);
            }
          } else {
            try {
              await loadRoomMessages(targetRoomId, pendingSeg.segmentId, pendingSeg.segmentTopic);
            } catch {
              await loadRoomMessages(targetRoomId);
            }
          }
        } else {
          await loadRoomMessages(targetRoomId);
        }
      } catch (err) {
        if (!cancelled) console.error(err);
      } finally {
        if (pendingSegmentRestoreRef.current?.roomId === targetRoomId) {
          pendingSegmentRestoreRef.current = null;
        }
      }
    })();

    return () => {
      cancelled = true;
      reattachAbortRef.current?.abort();
      reattachAbortRef.current = null;
    };
  }, [activeRoomId, draftMode, loadRoomMessages]);

  // Effect B: Reactive zero-race reattach — connects whenever the currently viewed room has
  // an active backend turn (even if global SSE turn_statuses_snapshot arrives AFTER mount!).
  // Never aborts on status->idle transition so the stream receives its own terminal done frame.
  const activeRoomNeedsReattach = Boolean(
    !draftMode &&
      activeRoomId &&
      !liveSquadFlowsByGroup[activeRoomId] &&
      (Boolean(liveRoomTurnStatuses[activeRoomId]) ||
        backgroundRunningRoomIds.includes(activeRoomId)),
  );

  useEffect(() => {
    if (!activeRoomNeedsReattach || !activeRoomId || draftMode) return;
    const targetRoomId = activeRoomId;

    // Skip if handleSend or an existing active reattach stream already owns this room
    if (
      activeTurnRoomIdRef.current === targetRoomId &&
      activeStreamAbortRef.current &&
      !activeStreamAbortRef.current.signal.aborted
    ) {
      return;
    }
    if (reattachAbortRef.current && !reattachAbortRef.current.signal.aborted) return;

    const attachCtrl = new AbortController();
    reattachAbortRef.current = attachCtrl;
    const wasRunningBeforeLoad = true;
    const pendingSeg =
      pendingSegmentRestoreRef.current?.roomId === targetRoomId
        ? pendingSegmentRestoreRef.current
        : null;

    void (async () => {
      let attached = false;
      let handledTerminal = false;
      let tempUserMsgId = "";
      let attachedRunId = "";

      const dedupMsgs = (list: ChatMessage[]) => {
        const seen = new Set<string>();
        return list.filter((m) => {
          if (seen.has(m.id)) return false;
          seen.add(m.id);
          return true;
        });
      };

      try {
        await api.attachActiveTurnStream(
          targetRoomId,
          {
            onRunStarted: (ev) => {
              if (attachCtrl.signal.aborted) return;
              attachedRunId = ev.runId;
            },
            onTurnIdle: (idleRoomId, meta) => {
              clearLiveRoomTurnStatus(idleRoomId);
              if (
                !attachCtrl.signal.aborted &&
                !pendingSeg &&
                (wasRunningBeforeLoad || meta?.recentlyFinishedAt != null)
              ) {
                void loadRoomMessages(targetRoomId).catch(() => {});
                api
                  .listRooms()
                  .then((res) => reconcileFreshRoomList(res.rooms))
                  .catch(() => {});
              }
            },
            onTurnSnapshot: (snap) => {
              if (attachCtrl.signal.aborted) return;
              attached = true;
              attachedRunId = snap.runId;
              activeTurnRoomIdRef.current = targetRoomId;
              activeTurnRunIdRef.current = snap.runId;
              liveRoomRunIdsRef.current[targetRoomId] = snap.runId;
              activeStreamAbortRef.current = attachCtrl;
              setStopping(false);

              if (snap.room) {
                upsertFreshRoom(snap.room);
              }

              if (snap.kind === "group_review") {
                setSending(false);
                setReviewRunning(true);
                if (snap.review) {
                  setLiveReview(snap.review);
                }
                return;
              }

              setReviewRunning(false);
              setLiveReview(null);
              setSending(true);
              setStreamingStartedAt(snap.startedAt || Date.now());
              setStreamingSteps(snap.steps || []);
              if (snap.plan && snap.plan.length > 0) {
                setLiveTaskPlan({
                  roomId: targetRoomId,
                  steps: snap.plan,
                  phase: "running",
                });
              }
              if (snap.interactivePrompt) {
                setLiveInteractivePrompt({
                  roomId: targetRoomId,
                  prompt: snap.interactivePrompt,
                });
              }
              setPendingApprovals(snap.pendingApprovals || []);
              setStreamingText(snap.text || "");
              setStreamingPersona(snap.persona || null);
              if (snap.userText) {
                setMessages((prev) => {
                  let lastRealMsg: ChatMessage | undefined;
                  for (let i = prev.length - 1; i >= 0; i -= 1) {
                    const item = prev[i];
                    if (item.role !== "system" && item.meta?.kind !== "client_notice") {
                      lastRealMsg = item;
                      break;
                    }
                  }
                  const candidateId = `reattach_temp_${snap.runId}`;
                  if (
                    (lastRealMsg &&
                      lastRealMsg.role === "user" &&
                      lastRealMsg.content.trim() === snap.userText.trim()) ||
                    prev.some((m) => m.id === candidateId)
                  ) {
                    return prev;
                  }
                  tempUserMsgId = candidateId;
                  return [
                    ...prev,
                    {
                      id: tempUserMsgId,
                      segmentId: snap.room?.activeSegmentId || "seg_001",
                      role: "user",
                      content: snap.userText,
                      attachments: snap.attachments,
                      createdAt: new Date(snap.startedAt || Date.now()).toISOString(),
                      estimatedTokens: 0,
                      meta: {
                        kind: "normal",
                        ...(snap.model ? { model: snap.model } : {}),
                      },
                    },
                  ];
                });
              }
            },
              onReviewStarted: (ev) => {
                if (attachCtrl.signal.aborted) return;
                setReviewRunning(true);
                setLiveReview({
                  reviewId: ev.reviewId,
                  topic: ev.topicMessage.content,
                  members: ev.members.map((m) => ({
                    personaId: m.personaId,
                    name: m.name,
                    avatar: m.avatar,
                    role: m.role,
                    ...(m.focus ? { focus: m.focus } : {}),
                    status: "waiting",
                    text: "",
                  })),
                });
              },
              onReviewMemberStart: (ev) => {
                if (attachCtrl.signal.aborted) return;
                setLiveReview((prev) =>
                  prev
                    ? {
                        ...prev,
                        members: prev.members.map((m) =>
                          m.personaId === ev.personaId ? { ...m, status: "streaming" } : m,
                        ),
                      }
                    : prev,
                );
              },
              onReviewMemberDelta: (ev) => {
                if (attachCtrl.signal.aborted) return;
                setLiveReview((prev) =>
                  prev
                    ? {
                        ...prev,
                        members: prev.members.map((m) =>
                          m.personaId === ev.personaId
                            ? { ...m, status: "streaming", text: m.text + ev.text }
                            : m,
                        ),
                      }
                    : prev,
                );
              },
              onReviewMemberDone: (ev) => {
                if (attachCtrl.signal.aborted) return;
                setLiveReview((prev) =>
                  prev
                    ? {
                        ...prev,
                        members: prev.members.map((m) =>
                          m.personaId === ev.personaId
                            ? {
                                ...m,
                                status: ev.error ? "error" : "done",
                                text: ev.message.content,
                                durationMs: ev.durationMs,
                                error: ev.error,
                              }
                            : m,
                        ),
                      }
                    : prev,
                );
              },
              onReviewLeadStart: (ev) => {
                if (attachCtrl.signal.aborted) return;
                setLiveReview((prev) =>
                  prev
                    ? {
                        ...prev,
                        leadSummary: {
                          personaId: ev.personaId,
                          name: ev.personaName,
                          avatar: ev.personaAvatar,
                          role: ev.personaRole,
                          status: "streaming",
                          text: "",
                        },
                      }
                    : prev,
                );
              },
              onReviewLeadDelta: (ev) => {
                if (attachCtrl.signal.aborted) return;
                setLiveReview((prev) =>
                  prev?.leadSummary
                    ? {
                        ...prev,
                        leadSummary: {
                          ...prev.leadSummary,
                          status: "streaming",
                          text: prev.leadSummary.text + ev.text,
                        },
                      }
                    : prev,
                );
              },
              onReviewLeadDone: (ev) => {
                if (attachCtrl.signal.aborted) return;
                setLiveReview((prev) =>
                  prev?.leadSummary
                    ? {
                        ...prev,
                        leadSummary: {
                          ...prev.leadSummary,
                          status: ev.error ? "error" : "done",
                          text: ev.message?.content || prev.leadSummary.text,
                          ...(ev.error ? { error: ev.error } : {}),
                        },
                      }
                    : prev,
                );
              },
              onReviewAborted: async (ev) => {
                if (attachCtrl.signal.aborted) return;
                handledTerminal = true;
                clearStopFallbackTimer();
                clearLiveRoomTurnStatus(targetRoomId);
                upsertFreshRoom(ev.room);
                await loadRoomMessages(targetRoomId).catch(() => {});
                setLiveReview(null);
              },
              onReviewDone: async (ev) => {
                if (attachCtrl.signal.aborted) return;
                handledTerminal = true;
                clearStopFallbackTimer();
                clearLiveRoomTurnStatus(targetRoomId);
                upsertFreshRoom(ev.room);
                await loadRoomMessages(targetRoomId).catch(() => {});
                setLiveReview(null);
              },
              onSpeakerResolved: (persona, updatedRoom) => {
                if (attachCtrl.signal.aborted) return;
                setStreamingPersona(persona);
                upsertFreshRoom(updatedRoom);
                setPersonas((prev) =>
                  prev.some((p) => p.id === persona.id)
                    ? prev.map((p) => (p.id === persona.id ? persona : p))
                    : [...prev, persona],
                );
              },
              onPersonaInitialized: (persona, updatedRoom) => {
                if (attachCtrl.signal.aborted) return;
                upsertFreshRoom(updatedRoom);
                setPersonas((prev) =>
                  prev.some((p) => p.id === persona.id)
                    ? prev.map((p) => (p.id === persona.id ? persona : p))
                    : [...prev, persona],
                );
              },
              onLlmSwitched: (ev) => {
                if (attachCtrl.signal.aborted) return;
                applyLlmSwitchedEvent(ev);
              },
              onStepUpsert: (step) => {
                if (attachCtrl.signal.aborted) return;
                upsertStreamStep(step);
              },
              onPlanUpdate: (steps) => {
                if (attachCtrl.signal.aborted) return;
                setLiveTaskPlan({
                  roomId: targetRoomId,
                  steps,
                  phase: "running",
                });
              },
              onPermissionRequest: (req) => {
                if (attachCtrl.signal.aborted) return;
                setPendingApprovals((prev) =>
                  prev.some((p) => p.requestId === req.requestId) ? prev : [...prev, req],
                );
              },
              onPermissionResolved: (ev) => {
                if (attachCtrl.signal.aborted) return;
                setPendingApprovals((prev) => prev.filter((p) => p.requestId !== ev.requestId));
              },
              onDelta: (delta) => {
                if (attachCtrl.signal.aborted) return;
                setStreamingText((prev) => prev + delta);
              },
              onAborted: async (ev) => {
                if (attachCtrl.signal.aborted) return;
                handledTerminal = true;
                clearStopFallbackTimer();
                clearLiveRoomTurnStatus(targetRoomId);
                invalidateRoomMessagesCache(targetRoomId);
                finalizeLiveTaskPlan(targetRoomId, "stopped");
                if (ev.room) {
                  upsertFreshRoom(ev.room);
                }
                if (ev.partialSaved && ev.userMessage && ev.assistantMessage) {
                  loadSeqRef.current += 1;
                  setMessages((prev) =>
                    dedupMsgs([
                      ...prev.filter((m) => !tempUserMsgId || m.id !== tempUserMsgId),
                      ev.userMessage!,
                      ev.assistantMessage!,
                    ]),
                  );
                } else {
                  await loadRoomMessages(targetRoomId).catch(() => {});
                  if (ev.restoredUserText && !isSystemSquadDispatchText(ev.restoredUserText)) {
                    setDraftTextForKey(targetRoomId, ev.restoredUserText);
                  }
                  if (ev.restoredAttachments && ev.restoredAttachments.length > 0) {
                    setDraftAttachmentsForKey(targetRoomId, ev.restoredAttachments);
                  }
                }
              },
              onDone: async (res) => {
                if (attachCtrl.signal.aborted) return;
                handledTerminal = true;
                clearStopFallbackTimer();
                clearLiveRoomTurnStatus(res.room.id);
                invalidateRoomMessagesCache(res.room.id);
        if (res.room.kind === "group" && res.assistantMessage?.personaId) {
          const replyPid = res.assistantMessage.personaId;
          for (const r of roomsRef.current) {
            if (
              r.kind === "direct" &&
              (r.primaryPersonaId === replyPid || r.personas[0]?.id === replyPid)
            ) {
              invalidateRoomMessagesCache(r.id);
            }
          }
          void api
            .listRooms()
            .then((listed) => {
              reconcileFreshRoomList(listed.rooms);
              setPersonas(listed.personas);
            })
            .catch(() => {});
        }
                finalizeLiveTaskPlan(targetRoomId, "completing", res.plan);
                upsertFreshRoom(res.room);
                if (res.room.personas.length > 0) {
                  setPersonas((prev) => {
                    const byId = new Map(prev.map((p) => [p.id, p]));
                    for (const p of res.room.personas) byId.set(p.id, p);
                    return Array.from(byId.values());
                  });
                }
                setTraces((prev) => [res.trace, ...prev].slice(0, 30));
                loadSeqRef.current += 1;
                const hadSyncedHistory = viewingSegmentRoomIdRef.current === targetRoomId;
                if (res.rollover.triggered || !hadSyncedHistory) {
                  const freshSeg = await api.getMessages(targetRoomId);
                  cacheRoomSegmentWindow(targetRoomId, freshSeg);
                  setMessages((prev) =>
                    dedupMsgs([
                      ...prev.filter((m) => !tempUserMsgId || m.id !== tempUserMsgId),
                      ...freshSeg.messages,
                      res.userMessage,
                      res.assistantMessage,
                    ]),
                  );
                  syncSegmentPaginationState(targetRoomId, freshSeg);
                } else {
                  setMessages((prev) =>
                    dedupMsgs([
                      ...prev.filter((m) => !tempUserMsgId || m.id !== tempUserMsgId),
                      res.userMessage,
                      res.assistantMessage,
                    ]),
                  );
                }
                api
                  .listTrails()
                  .then((t) => setTrails(t.trails))
                  .catch(() => {});
              },
              onError: async (msg) => {
                if (attachCtrl.signal.aborted) return;
                handledTerminal = true;
                clearStopFallbackTimer();
                clearLiveRoomTurnStatus(targetRoomId);
                finalizeLiveTaskPlan(targetRoomId, "stopped");
                setLiveReview(null);
                await loadRoomMessages(targetRoomId).catch(() => {});
                appendSystemNotice(
                  `生成异常：${msg}`,
                  targetRoomId,
                  attachedRunId ? `run_err:${attachedRunId}` : undefined,
                );
              },
            },
            attachCtrl.signal,
          );
          if (!handledTerminal && !attachCtrl.signal.aborted) {
            clearLiveRoomTurnStatus(targetRoomId);
            invalidateRoomMessagesCache(targetRoomId);
            await loadRoomMessages(targetRoomId).catch(() => {});
          }
        } catch {
          if (!attachCtrl.signal.aborted) {
            clearLiveRoomTurnStatus(targetRoomId);
            invalidateRoomMessagesCache(targetRoomId);
            await loadRoomMessages(targetRoomId).catch(() => {});
          }
        } finally {
          if (activeStreamAbortRef.current === attachCtrl) {
            activeStreamAbortRef.current = null;
          }
          if (activeTurnRoomIdRef.current === targetRoomId && activeStreamAbortRef.current === null) {
            activeTurnRoomIdRef.current = "";
          }
          if (attachedRunId && activeTurnRunIdRef.current === attachedRunId) {
            activeTurnRunIdRef.current = "";
          }
          if (attached && !attachCtrl.signal.aborted) {
            clearStopFallbackTimer();
            setSending(false);
            setReviewRunning(false);
            setLiveReview(null);
            setStopping(false);
            setStreamingText("");
            setStreamingSteps([]);
            setPendingApprovals([]);
            setStreamingPersona(null);
            setStreamingStartedAt(null);
            setLiveTaskPlan((prev) =>
              prev && prev.roomId === targetRoomId && prev.phase === "running"
                ? { ...prev, phase: "stopped" }
                : prev,
            );
            setBackgroundRunningRoomIds((prev) => prev.filter((id) => id !== targetRoomId));
          }
          if (reattachAbortRef.current === attachCtrl) {
            reattachAbortRef.current = null;
          }
        }
      })();
  }, [
    activeRoomNeedsReattach,
    activeRoomId,
    draftMode,
    loadRoomMessages,
    cacheRoomSegmentWindow,
    syncSegmentPaginationState,
    clearStopFallbackTimer,
    clearLiveRoomTurnStatus,
    finalizeLiveTaskPlan,
    appendSystemNotice,
  ]);

  const upsertStreamStep = (step: ExecutionStep) => {
    setStreamingSteps((prev) => {
      const idx = prev.findIndex((s) => s.id === step.id);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = step;
        return copy;
      }
      return [...prev, step];
    });
  };

  const clearForegroundTurnState = useCallback(() => {
    const streamCtrl = activeStreamAbortRef.current;
    clearStopFallbackTimer();
    if (streamCtrl) {
      detachedStreamsRef.current.add(streamCtrl);
      activeStreamAbortRef.current = null;
      streamCtrl.abort();
    }
    if (reattachAbortRef.current) {
      reattachAbortRef.current.abort();
      reattachAbortRef.current = null;
    }
    activeTurnRoomIdRef.current = "";
    activeTurnRunIdRef.current = "";
    roomLiveTurnCacheRef.current.clear();
    setSending(false);
    setReviewRunning(false);
    setLiveReview(null);
    setStopping(false);
    setStreamingText("");
    setStreamingSteps([]);
    setPendingApprovals([]);
    setStreamingPersona(null);
    setStreamingStartedAt(null);
    setLiveTaskPlan(null);
    setLiveInteractivePrompt(null);
  }, [clearStopFallbackTimer]);

  const detachForegroundTurnToBackground = useCallback(() => {
    const fg = liveForegroundRef.current;
    if (!fg.sending && !fg.reviewRunning) return;
    const runningRoomId = activeTurnRoomIdRef.current || activeRoomIdRef.current;
    const runningRunId = activeTurnRunIdRef.current || (runningRoomId ? liveRoomRunIdsRef.current[runningRoomId] || "" : "");
    const streamCtrl = activeStreamAbortRef.current;

    if (runningRoomId && (fg.sending || fg.reviewRunning)) {
      const bgState: LiveRoomTurnStatus =
        fg.pendingApprovals.length > 0 ? "waiting_approval" : "typing";
      setLiveRoomTurnStatuses((prev) =>
        prev[runningRoomId] === bgState ? prev : { ...prev, [runningRoomId]: bgState },
      );
      setBackgroundRunningRoomIds((prev) =>
        prev.includes(runningRoomId) ? prev : [...prev, runningRoomId],
      );
      const currentMsgs = messagesRef.current;
      const optimisticUserMsg = [...currentMsgs]
        .reverse()
        .find(
          (m) =>
            m.role === "user" &&
            (m.id.startsWith("temp_") || m.id.startsWith("reattach_temp_")),
        );
      roomLiveTurnCacheRef.current.set(runningRoomId, {
        kind: fg.reviewRunning ? "group_review" : "chat",
        runId: runningRunId,
        startedAt: fg.streamingStartedAt,
        steps: fg.streamingSteps,
        text: fg.streamingText,
        plan: fg.liveTaskPlan && fg.liveTaskPlan.roomId === runningRoomId ? fg.liveTaskPlan : null,
        persona: fg.streamingPersona,
        pendingApprovals: fg.pendingApprovals,
        interactivePrompt:
          fg.liveInteractivePrompt && fg.liveInteractivePrompt.roomId === runningRoomId
            ? fg.liveInteractivePrompt
            : null,
        review: fg.liveReview,
        ...(optimisticUserMsg ? { optimisticUserMsg } : {}),
      });
    }

    clearStopFallbackTimer();
    if (streamCtrl) {
      detachedStreamsRef.current.add(streamCtrl);
      activeStreamAbortRef.current = null;
      streamCtrl.abort();
    }
    activeTurnRoomIdRef.current = "";
    activeTurnRunIdRef.current = "";
    setSending(false);
    setReviewRunning(false);
    setLiveReview(null);
    setStopping(false);
    setStreamingText("");
    setStreamingSteps([]);
    setPendingApprovals([]);
    setStreamingPersona(null);
    setStreamingStartedAt(null);
    setLiveTaskPlan(null);
    setLiveInteractivePrompt(null);
  }, [clearStopFallbackTimer]);

  const handleStartDraft = (prefillText = "", options?: { skipDetach?: boolean }) => {
    if (!options?.skipDetach && (sending || reviewRunning)) {
      detachForegroundTurnToBackground();
    }
    userNavigatedDuringBootRef.current = true;
    pendingSegmentRestoreRef.current = null;
    setActiveRail("chats");
    setDraftMode(true);
    setDraftAuthPreset(null);
    setActiveRoomId("");
    setMessagesRoomId("");
    setMessages([]);
    setDraftNotices([]);
    setOldestPrevSegId(null);
    setHasMoreOlderMessages(false);
    setOlderCursor(null);
    setNextSegId(null);
    setViewingSegmentRoomId(null);
    setViewingSegmentId(null);
    setViewingSegmentTopic(undefined);
    setLiveReview(null);
    const nextText = prefillText || readDraftText(DRAFT_FALLBACK_KEY, draftTextMemoryRef.current);
    setDraftTextForKey(DRAFT_FALLBACK_KEY, nextText);
    setAttachments(readDraftAttachments(DRAFT_FALLBACK_KEY, draftAttachmentsMemoryRef.current));
    handleCloseRightTab(CHAT_INFO_TAB_ID);
    setShowSummaryBaton(false);
    setShowSearch(false);
    setMobileSidebarOpen(false);
    setRightDrawerExpanded(false);
    if (viewportWidth < 680 && isPreviewOpen) {
      setRightPaneOpen(false);
    }
  };

  const handleSelectRoomRef = useRef<((roomId: string) => void) | null>(null);
  const handleSelectRoom = (roomId: string) => {
    const wasUnread = Boolean(unreadRoomStatusesRef.current[roomId]);
    if (roomId === activeRoomId && !draftMode) {
      setActiveRail("chats");
      if (wasUnread) {
        triggerUnreadEntryForRoom(roomId);
      }
      clearUnreadRoomStatus(roomId);
      setMobileSidebarOpen(false);
      if (viewportWidth < 680 && isPreviewOpen) {
        handleCollapseRightPane();
      }
      return;
    }
    if (
      activeRoomId &&
      messagesRoomId === activeRoomId &&
      messages.length > 0 &&
      !unreadRoomStatusesRef.current[activeRoomId]
    ) {
      const lastPersistedId = findLastPersistedMessageId(messages);
      if (lastPersistedId) {
        recordRoomLastSeen(activeRoomId, lastPersistedId);
      }
    }
    if (sending || reviewRunning) {
      detachForegroundTurnToBackground();
    }
    userNavigatedDuringBootRef.current = true;
    pendingSegmentRestoreRef.current = null;
    setActiveRail("chats");
    if (wasUnread) {
      triggerUnreadEntryForRoom(roomId, true);
    } else {
      setUnreadEntrySignal(null);
    }
    clearUnreadRoomStatus(roomId);
    setDraftMode(false);
    setDraftNotices([]);
    const cachedSeg = roomMessagesCacheRef.current.get(roomId);
    const isStillRunning =
      Boolean(liveRoomTurnStatusesRef.current[roomId]) ||
      backgroundRunningRoomIdsRef.current.includes(roomId) ||
      Boolean(liveRoomRunIdsRef.current[roomId]);
    const cachedLive = isStillRunning ? roomLiveTurnCacheRef.current.get(roomId) : undefined;
    roomLiveTurnCacheRef.current.delete(roomId);

    const baseCachedMsgs = cachedSeg
      ? (() => {
          const pendingNotices = pendingRoomNoticesRef.current[roomId] || [];
          return pendingNotices.length > 0
            ? [...cachedSeg.messages, ...pendingNotices]
            : cachedSeg.messages;
        })()
      : [];
    const optMsg = cachedLive?.optimisticUserMsg;
    const hasOptAlready = optMsg
      ? baseCachedMsgs.some(
          (m) =>
            m.id === optMsg.id ||
            (m.role === "user" && m.content.trim() === optMsg.content.trim()),
        )
      : true;
    const hydratedCachedMsgs =
      optMsg && !hasOptAlready ? [...baseCachedMsgs, optMsg] : baseCachedMsgs;

    if (cachedSeg) {
      setMessagesRoomId(roomId);
      setMessages(hydratedCachedMsgs);
      syncSegmentPaginationState(roomId, cachedSeg);
    } else {
      setMessagesRoomId(roomId);
      setMessages(optMsg ? [optMsg] : []);
      setViewingSegmentRoomId(null);
      setOldestPrevSegId(null);
      setHasMoreOlderMessages(false);
      setOlderCursor(null);
      setNextSegId(null);
      setViewingSegmentId(null);
      setViewingSegmentTopic(undefined);
    }
    setActiveRoomId(roomId);
    if (cachedLive) {
      activeTurnRoomIdRef.current = roomId;
      activeTurnRunIdRef.current = cachedLive.runId;
      setStopping(false);
      if (cachedLive.kind === "group_review") {
        setSending(false);
        setReviewRunning(true);
        setLiveReview(cachedLive.review);
        setStreamingText("");
        setStreamingSteps([]);
        setPendingApprovals([]);
        setStreamingPersona(null);
        setStreamingStartedAt(null);
        setLiveTaskPlan(null);
        setLiveInteractivePrompt(null);
      } else {
        setReviewRunning(false);
        setLiveReview(null);
        setSending(true);
        setStreamingStartedAt(cachedLive.startedAt || Date.now());
        setStreamingSteps(cachedLive.steps);
        setStreamingText(cachedLive.text);
        setStreamingPersona(cachedLive.persona);
        setPendingApprovals(cachedLive.pendingApprovals);
        setLiveTaskPlan(cachedLive.plan);
        setLiveInteractivePrompt(cachedLive.interactivePrompt);
      }
    } else {
      setLiveReview(null);
    }
    setShowSummaryBaton(false);
    setShowSearch(false);
    setMobileSidebarOpen(false);
    setRightDrawerExpanded(false);
    if (viewportWidth < 680 && isPreviewOpen) {
      setRightPaneOpen(false);
    }
    const nextRoomObj = rooms.find((r) => r.id === roomId);
    if (nextRoomObj && (nextRoomObj.kind === "group" || nextRoomObj.personas.length > 1)) {
      setPreferredSquadGroupId(nextRoomObj.id);
    }
    loadComposerDraftForKey(roomId);
  };

  const activeSquadLiveFlow = useMemo(
    () => (!draftMode && activeRoomId ? liveSquadFlowsByGroup[activeRoomId] || null : null),
    [draftMode, activeRoomId, liveSquadFlowsByGroup],
  );

  const handleStopGeneration = useCallback(() => {
    const roomIdToAbort =
      activeTurnRoomIdRef.current || (!draftMode && selectedRoom ? activeRoomId : "");
    const activeSquadMatch = roomIdToAbort ? getActiveSquadGroupForRoom(roomIdToAbort) : null;
    const isSquadOnlyRunning = Boolean(activeSquadLiveFlow) || Boolean(activeSquadMatch);

    if (steerInterruptInProgressRef.current) {
      // User explicitly hit Stop while a mid-flight steer handoff was waiting for Turn 1 settlement:
      // cancel the pending Turn 2 launch and keep the room cleanly stopped.
      steerCancelledByStopRef.current = true;
      setStopping(true);
      if (activeSquadMatch) {
        stopSquadFlowByRoom(roomIdToAbort, activeSquadMatch.role);
      }
      if (roomIdToAbort) {
        api.abortRoomTurn(roomIdToAbort).catch(() => {});
      }
      return;
    }

    if ((!sending && !reviewRunning && !isSquadOnlyRunning) || stopping) return;

    // 1. Unified Squad Flow Master/Micro Stop: halts active backend member turn & freezes entire pipeline
    if (activeSquadMatch) {
      stopSquadFlowByRoom(roomIdToAbort, activeSquadMatch.role);
      if (!sending && !reviewRunning) {
        // Pure group-level squad pipeline stop completes synchronously with 0ms UI feedback
        setStopping(false);
        return;
      }
    }

    setStopping(true);
    const runIdToAbort = activeTurnRunIdRef.current;
    if (roomIdToAbort) {
      finalizeLiveTaskPlan(roomIdToAbort, "stopped");
    }

    if (roomIdToAbort || runIdToAbort) {
      const abortReq = roomIdToAbort
        ? api.abortRoomTurn(roomIdToAbort)
        : api.abortRun(runIdToAbort);
      abortReq.catch(() => {
        activeStreamAbortRef.current?.abort();
      });
      // Safety net: if SSE doesn't close gracefully within 1.5s, force-close client fetch & sync state
      clearStopFallbackTimer();
      stopFallbackTimerRef.current = window.setTimeout(() => {
        activeStreamAbortRef.current?.abort();
        if (roomIdToAbort) {
          invalidateRoomMessagesCache(roomIdToAbort);
          loadRoomMessages(roomIdToAbort).catch(() => {});
        }
      }, 1500);
    } else {
      activeStreamAbortRef.current?.abort();
    }
  }, [
    sending,
    reviewRunning,
    activeSquadLiveFlow,
    stopping,
    draftMode,
    selectedRoom,
    activeRoomId,
    clearStopFallbackTimer,
    invalidateRoomMessagesCache,
    loadRoomMessages,
    finalizeLiveTaskPlan,
  ]);

  // Secondary confirmation gate before Esc aborts a running task
  const handleRequestStopWithConfirm = useCallback(() => {
    if ((!sending && !reviewRunning && !activeSquadLiveFlow) || stopping) return;
    setConfirmStopTask(true);
  }, [sending, reviewRunning, activeSquadLiveFlow, stopping]);

  // Auto-close the stop-task confirmation if the running task settles on its own
  useEffect(() => {
    if (!confirmStopTask) return;
    if (!sending && !reviewRunning && !activeSquadLiveFlow) {
      setConfirmStopTask(false);
    }
  }, [confirmStopTask, sending, reviewRunning, activeSquadLiveFlow]);

  // Global Esc shortcut opens confirmation before stopping an active task
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (!sending && !reviewRunning && !activeSquadLiveFlow) return;
      if (
        Boolean(profilePersona) ||
        showSummaryBaton ||
        showSettingsWindow ||
        showSearch ||
        showRoomAuthModal ||
        Boolean(confirmPromoteRoom) ||
        Boolean(confirmStopTask) ||
        Boolean(confirmDeleteRoom) ||
        Boolean(confirmRewind) ||
        Boolean(confirmDissolveGroup) ||
        Boolean(confirmBatchDeleteRooms) ||
        Boolean(confirmBatchCreateGroup) ||
        Boolean(confirmBatchCleanContacts)
      ) {
        return;
      }
      e.preventDefault();
      handleRequestStopWithConfirm();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    sending,
    reviewRunning,
    activeSquadLiveFlow,
    profilePersona,
    showSummaryBaton,
    showSettingsWindow,
    showSearch,
    showRoomAuthModal,
    confirmPromoteRoom,
    confirmStopTask,
    confirmDeleteRoom,
    confirmRewind,
    confirmDissolveGroup,
    confirmBatchDeleteRooms,
    confirmBatchCreateGroup,
    confirmBatchCleanContacts,
    handleRequestStopWithConfirm,
  ]);

  const runParallelGroupReview = async (
    groupRoom: VirtualRoom,
    topic: string,
    reviewOptions?: {
      memberPersonaIds?: string[];
      memberFocusById?: Record<string, string>;
      leadPersonaId?: string;
      skipTopicMessage?: boolean;
    },
  ) => {
    const streamController = new AbortController();
    const clientRunId = createClientRunId();
    let currentRunId = clientRunId;
    activeStreamAbortRef.current = streamController;
    activeTurnRoomIdRef.current = groupRoom.id;
    activeTurnRunIdRef.current = clientRunId;
    liveRoomRunIdsRef.current[groupRoom.id] = clientRunId;

    clearUnreadRoomStatus(groupRoom.id);
    setLiveRoomTurnStatuses((prev) =>
      prev[groupRoom.id] === "typing" ? prev : { ...prev, [groupRoom.id]: "typing" },
    );
    markLiveRoomTurnStarted(groupRoom.id);
    const optimisticGroupUpdatedAt = new Date().toISOString();
    setRooms((prev) =>
      prev.map((r) =>
        r.id === groupRoom.id ? { ...r, updatedAt: optimisticGroupUpdatedAt } : r,
      ),
    );
    setBackgroundRunningRoomIds((prev) =>
      prev.includes(groupRoom.id) ? prev : [...prev, groupRoom.id],
    );

    setReviewRunning(true);
    setStopping(false);
    clearComposerDraftForKey(groupRoom.id);
    setLastRewindByRoom((prev) => {
      if (!prev[groupRoom.id]) return prev;
      const copy = { ...prev };
      delete copy[groupRoom.id];
      return copy;
    });
    const initialMembers =
      reviewOptions?.memberPersonaIds && reviewOptions.memberPersonaIds.length > 0
        ? groupRoom.personas.filter((p) => reviewOptions.memberPersonaIds!.includes(p.id))
        : groupRoom.personas;
    setLiveReview({
      reviewId: `pending_${Date.now()}`,
      topic,
      members: initialMembers.map((p) => {
        const focus = reviewOptions?.memberFocusById?.[p.id];
        return {
          personaId: p.id,
          name: p.name,
          avatar: p.avatar,
          role: p.role,
          ...(focus ? { focus } : {}),
          status: "waiting",
          text: "",
        };
      }),
    });

    const isDetached = () => detachedStreamsRef.current.has(streamController);

    try {
      await api.runGroupReviewStream(
        groupRoom.id,
        topic,
        {
          onRunStarted: (ev) => {
            currentRunId = ev.runId;
            liveRoomRunIdsRef.current[groupRoom.id] = ev.runId;
            if (!isDetached() && activeStreamAbortRef.current === streamController) {
              activeTurnRunIdRef.current = ev.runId;
            }
          },
          onStarted: (ev) => {
            if (isDetached()) return;
            setLiveReview({
              reviewId: ev.reviewId,
              topic,
              members: ev.members.map((m) => ({
                personaId: m.personaId,
                name: m.name,
                avatar: m.avatar,
                role: m.role,
                ...(m.focus ? { focus: m.focus } : {}),
                status: "waiting",
                text: "",
              })),
            });
          },
          onMemberStart: (ev) => {
            if (isDetached()) return;
            setLiveReview((prev) =>
              prev
                ? {
                    ...prev,
                    members: prev.members.map((m) =>
                      m.personaId === ev.personaId ? { ...m, status: "streaming" } : m,
                    ),
                  }
                : prev,
            );
          },
          onMemberDelta: (ev) => {
            if (isDetached()) return;
            setLiveReview((prev) =>
              prev
                ? {
                    ...prev,
                    members: prev.members.map((m) =>
                      m.personaId === ev.personaId
                        ? { ...m, status: "streaming", text: m.text + ev.text }
                        : m,
                    ),
                  }
                : prev,
            );
          },
          onMemberDone: (ev) => {
            if (isDetached()) return;
            setLiveReview((prev) =>
              prev
                ? {
                    ...prev,
                    members: prev.members.map((m) =>
                      m.personaId === ev.personaId
                        ? {
                            ...m,
                            status: ev.error ? "error" : "done",
                            text: ev.message.content,
                            durationMs: ev.durationMs,
                            error: ev.error,
                          }
                        : m,
                    ),
                  }
                : prev,
            );
          },
          onLeadStart: (ev) => {
            if (isDetached()) return;
            setLiveReview((prev) =>
              prev
                ? {
                    ...prev,
                    leadSummary: {
                      personaId: ev.personaId,
                      name: ev.personaName,
                      avatar: ev.personaAvatar,
                      role: ev.personaRole,
                      status: "streaming",
                      text: "",
                    },
                  }
                : prev,
            );
          },
          onLeadDelta: (ev) => {
            if (isDetached()) return;
            setLiveReview((prev) =>
              prev?.leadSummary
                ? {
                    ...prev,
                    leadSummary: {
                      ...prev.leadSummary,
                      status: "streaming",
                      text: prev.leadSummary.text + ev.text,
                    },
                  }
                : prev,
            );
          },
          onLeadDone: (ev) => {
            if (isDetached()) return;
            setLiveReview((prev) =>
              prev?.leadSummary
                ? {
                    ...prev,
                    leadSummary: {
                      ...prev.leadSummary,
                      status: ev.error ? "error" : "done",
                      text: ev.message?.content || prev.leadSummary.text,
                      ...(ev.error ? { error: ev.error } : {}),
                    },
                  }
                : prev,
            );
          },
          onAborted: async (ev) => {
            if (isDetached()) return;
            clearStopFallbackTimer();
            clearLiveRoomTurnStatus(groupRoom.id);
            upsertFreshRoom(ev.room);
            await loadRoomMessages(groupRoom.id);
            setLiveReview(null);
          },
          onDone: async (ev) => {
            if (isDetached()) return;
            clearStopFallbackTimer();
            clearLiveRoomTurnStatus(groupRoom.id);
            upsertFreshRoom(ev.room);
            await loadRoomMessages(groupRoom.id);
            setLiveReview(null);
          },
          onError: (msg) => {
            if (isDetached()) return;
            clearLiveRoomTurnStatus(groupRoom.id);
            appendSystemNotice(
              `群交叉审核失败：${msg}`,
              groupRoom.id,
              currentRunId ? `run_err:${currentRunId}` : undefined,
            );
            setLiveReview(null);
          },
        },
        reviewOptions?.memberPersonaIds,
        streamController.signal,
        clientRunId,
        language,
        {
          memberFocusById: reviewOptions?.memberFocusById,
          leadPersonaId: reviewOptions?.leadPersonaId,
          skipTopicMessage: reviewOptions?.skipTopicMessage,
        },
      );
    } catch (err) {
      if (!streamController.signal.aborted && !isDetached()) {
        clearLiveRoomTurnStatus(groupRoom.id);
        appendSystemNotice(
          `群交叉审核失败：${(err as Error).message}`,
          groupRoom.id,
          currentRunId ? `run_err:${currentRunId}` : undefined,
        );
        setLiveReview(null);
      }
    } finally {
      if (activeStreamAbortRef.current === streamController) {
        clearStopFallbackTimer();
        activeStreamAbortRef.current = null;
        activeTurnRoomIdRef.current = "";
        activeTurnRunIdRef.current = "";
        setReviewRunning(false);
        setStopping(false);
        requestAnimationFrame(() => composerRef.current?.focus());
      }
    }
  };

  const handleSend = async (
    overrideText?: string,
    overrideAttachments?: ChatAttachment[],
    overrideRoom?: VirtualRoom,
    options?: { forceNewDraft?: boolean },
  ) => {
    const text = (overrideText ?? inputText).trim();
    const outgoingAttachments =
      overrideAttachments !== undefined
        ? overrideAttachments.length > 0
          ? [...overrideAttachments]
          : undefined
        : attachments.length > 0
          ? [...attachments]
          : undefined;
    if (!text && !outgoingAttachments) return;

    const forceNewDraft = Boolean(options?.forceNewDraft);
    const targetRoomForTurn = forceNewDraft
      ? null
      : overrideRoom ??
        selectedRoom ??
        (activeTurnRoomIdRef.current
          ? rooms.find((r) => r.id === activeTurnRoomIdRef.current) ?? null
          : null);
    const isDraftTurn = forceNewDraft ? true : overrideRoom ? false : !targetRoomForTurn;
    const sourceDraftKey = getComposerDraftKey(targetRoomForTurn?.id, isDraftTurn);
    const isGroup = Boolean(
      targetRoomForTurn &&
        (targetRoomForTurn.kind === "group" || targetRoomForTurn.personas.length > 1),
    );

    const isMidFlightInterrupt = sending || reviewRunning || Boolean(activeSquadLiveFlow);
    let steerContinuation = false;
    let syncedMessagesBeforeSend: ChatMessage[] | null = null;
    let effectiveTargetRoom: VirtualRoom | null = targetRoomForTurn;

    if (isMidFlightInterrupt) {
      if (steerInterruptInProgressRef.current) return;
      if (isDraftTurn || !targetRoomForTurn) {
        // Draft room has no persisted roomId yet; gently stop before retry
        handleStopGeneration();
        return;
      }

      steerInterruptInProgressRef.current = true;
      steerCancelledByStopRef.current = false;
      if (overrideText === undefined) {
        setDraftTextForKey(sourceDraftKey, "");
      }
      if (overrideAttachments === undefined) {
        setDraftAttachmentsForKey(sourceDraftKey, []);
      }
      // Always detach any foreground SSE stream (including member re-attached streams)
      // BEFORE interrupting backend or squad pipeline so stale `onAborted` cannot clobber Turn 2.
      const oldStreamCtrl = activeStreamAbortRef.current;
      if (oldStreamCtrl) {
        detachedStreamsRef.current.add(oldStreamCtrl);
        oldStreamCtrl.abort();
        activeStreamAbortRef.current = null;
      }
      clearStopFallbackTimer();
      if (reviewRunning) {
        setReviewRunning(false);
        setLiveReview(null);
      }
      setStopping(false);

      try {
        const activeSquadMatch = getActiveSquadGroupForRoom(targetRoomForTurn.id);
        if (activeSquadMatch || activeSquadLiveFlow) {
          // Mid-flight append during active Squad pipeline ("断点续传"):
          // Gracefully pause at current node, preserve completed nodes & sync checkpoint to SQLite!
          const steerSource: "group" | "member" =
            activeSquadMatch?.role || (isGroup ? "group" : "member");
          await pauseSquadFlowForSteer(targetRoomForTurn.id, steerSource, text);
          steerContinuation = true;
          try {
            const freshRoomRes = await api.getRoom(targetRoomForTurn.id);
            effectiveTargetRoom = freshRoomRes.room;
            upsertFreshRoom(freshRoomRes.room);
            const freshSeg = await api.getMessages(targetRoomForTurn.id);
            syncedMessagesBeforeSend = freshSeg.messages;
          } catch {
            // continue with current state
          }
        } else {
          // Mid-flight append during single-agent or parallel review turn:
          // Await backend abort settlement (preserving Turn 1's user prompt and any partial reply!),
          // then seamlessly launch Turn 2 as a merged continuation.
          await api
            .abortRoomTurn(targetRoomForTurn.id, {
              reason: "user_append_steer",
              keepUserMessage: true,
              wait: true,
            })
            .catch(() => {});
          steerContinuation = true;
          try {
            const freshSeg = await api.getMessages(targetRoomForTurn.id);
            syncedMessagesBeforeSend = freshSeg.messages;
          } catch {
            // continue with current messages
          }
        }
      } finally {
        steerInterruptInProgressRef.current = false;
      }

      if (steerCancelledByStopRef.current) {
        steerCancelledByStopRef.current = false;
        activeTurnRoomIdRef.current = "";
        activeTurnRunIdRef.current = "";
        setSending(false);
        setStopping(false);
        setStreamingText("");
        setStreamingSteps([]);
        setPendingApprovals([]);
        setStreamingPersona(null);
        setStreamingStartedAt(null);
        if (syncedMessagesBeforeSend) {
          setMessages(syncedMessagesBeforeSend);
          invalidateRoomMessagesCache(targetRoomForTurn.id);
        } else {
          await loadRoomMessages(targetRoomForTurn.id).catch(() => {});
        }
        if (overrideText === undefined && text) {
          setDraftTextForKey(sourceDraftKey, text);
        }
        if (overrideAttachments === undefined && outgoingAttachments?.length) {
          setDraftAttachmentsForKey(sourceDraftKey, outgoingAttachments);
        }
        return;
      }
    }

    // Natural chat/voice confirmation shortcut: if the last assistant message has an unexecuted
    // SquadDispatchCard and the user replies with a short confirmation ("开始" / "继续" / "go"),
    // immediately execute that pending Task Map plan instead of wasting an LLM turn on plain text!
    if (
      !isMidFlightInterrupt &&
      !isDraftTurn &&
      effectiveTargetRoom &&
      uiPlugins["squad-board"] &&
      !outgoingAttachments &&
      isShortExecuteConfirmation(text)
    ) {
      const lastNonSystem = [...messages]
        .reverse()
        .find((m) => m.role === "user" || m.role === "assistant");
      if (lastNonSystem?.role === "assistant") {
        const parsedPending = extractSquadPlanFromMessage(lastNonSystem.content, language);
        const pendingRecordKey = `${effectiveTargetRoom.id}:${lastNonSystem.id}`;
        if (parsedPending.plan && !getSquadDispatchRecord(pendingRecordKey)) {
          if (overrideText === undefined) {
            setDraftTextForKey(sourceDraftKey, "");
          }
          try {
            const recRes = await api.recordRoomMessage(effectiveTargetRoom.id, {
              role: "user",
              content: text,
            });
            clearLastRewindForRoom(effectiveTargetRoom.id);
            reconcileFreshRoomList(recRes.rooms);
            invalidateRoomMessagesCache(effectiveTargetRoom.id);
            await loadRoomMessages(effectiveTargetRoom.id).catch(() => {});
            await handleExecuteSquadPlan(
              parsedPending.plan,
              parsedPending.plan.delegates,
              pendingRecordKey,
              parsedPending.plan.removeMembers,
              recRes.room,
            );
            return;
          } catch {
            // Fall through to normal send if shortcut fails
          }
        }
      }
    }

    // Short natural-language breakpoint resume shortcut: when a squad pipeline is paused/halted
    // in this group and the user simply says "继续 / 接着做 / 继续推进 / resume" (with no new
    // requirement or attachments), resume directly from the exact breakpoint without re-running
    // already-completed nodes!
    if (
      !isDraftTurn &&
      effectiveTargetRoom &&
      isGroup &&
      !outgoingAttachments?.length
    ) {
      const normalizedResumeCmd = text
        .trim()
        .replace(/[！!。.,，？?~～\s]+/g, "")
        .toLowerCase();
      const isPureBreakpointResumeCmd =
        /^(继续|接着做|接着干|继续做|继续干|继续推进|继续执行|往下推进|往下做|接着往下推|接着往下做|继续后续|继续后续流程|恢复流程|断点续传|重试|continue|resume|proceed|retry)$/.test(
          normalizedResumeCmd,
        );
      if (isPureBreakpointResumeCmd) {
        const pausedForResume =
          pausedSquadRecord?.groupRoomId === effectiveTargetRoom.id
            ? pausedSquadRecord
            : getPausedSquadRecordForRoom(effectiveTargetRoom.id);
        if (pausedForResume?.groupRoomId === effectiveTargetRoom.id) {
          if (overrideText === undefined) {
            setDraftTextForKey(sourceDraftKey, "");
          }
          try {
            const recRes = await api.recordRoomMessage(effectiveTargetRoom.id, {
              role: "user",
              content: text,
            });
            clearLastRewindForRoom(effectiveTargetRoom.id);
            reconcileFreshRoomList(recRes.rooms);
            invalidateRoomMessagesCache(effectiveTargetRoom.id);
            await loadRoomMessages(effectiveTargetRoom.id).catch(() => {});
            await handleResumeSquadFlow(pausedForResume.key, "with_latest");
            return;
          } catch {
            // Fall through to normal send if shortcut fails
          }
        }
      }
    }

    // `@所有人` / `@全体` / `@all` inside a group:
    // - When squad-board is enabled and a real main-line coordinator exists in a >=2-member group,
    //   route FIRST to the main-line partner so AI decides: direct answer vs focused parallel
    //   discussion (`tedcub-review` + lead report) vs Task Map pipeline (`tedcub-squad`).
    // - Otherwise fall back to direct parallel review (still returning to lead if available).
    const reviewMentionRe = /@(?:所有人|全体|all)(?=\s|$|[，。！？,.!?:：])/i;
    let explicitLeadPersonaId: string | undefined;
    let shouldAutoHostGroup = false;
    let coordinatedBroadcastLeadId: string | undefined;

    if (!isDraftTurn && effectiveTargetRoom && isGroup && reviewMentionRe.test(text)) {
      const baseTopic = text
        .replace(/@(?:所有人|全体|all)(?:\s|[，。！？,.!?:：])*/gi, "")
        .trim();
      const attSummary = outgoingAttachments
        ? outgoingAttachments
            .map((a) =>
              a.textExcerpt?.trim()
                ? `[附件 ${a.name}]\n${a.textExcerpt.trim().slice(0, 1200)}`
                : `[附件 ${a.name}]`,
            )
            .join("\n")
        : "";
      const cleanedTopic = [baseTopic, attSummary].filter(Boolean).join("\n\n").trim();
      if (!cleanedTopic) {
        appendSystemNotice("请在 @所有人 后输入需要大家讨论或协同处理的事情", effectiveTargetRoom.id);
        return;
      }

      const pausedForThisGroup =
        pausedSquadRecord?.groupRoomId === effectiveTargetRoom.id
          ? pausedSquadRecord
          : getPausedSquadRecordForRoom(effectiveTargetRoom.id);
      const defaultTarget = resolveGroupDefaultSpeakerClient(effectiveTargetRoom, {
        hasPausedRecord: pausedForThisGroup?.groupRoomId === effectiveTargetRoom.id,
        liveLeadPersonaId: pausedForThisGroup?.leadPersonaId,
      });
      const candidateLead =
        defaultTarget.persona &&
        !isEphemeralSquadPersona(defaultTarget.persona) &&
        !isAutoConjuredHostPersona(defaultTarget.persona)
          ? defaultTarget.persona
          : resolveGroupLeadPersonaClient(effectiveTargetRoom, pausedForThisGroup?.leadPersonaId);

      if (
        uiPlugins["squad-board"] &&
        candidateLead &&
        !isAutoConjuredHostPersona(candidateLead) &&
        effectiveTargetRoom.personas.length >= 2
      ) {
        explicitLeadPersonaId = candidateLead.id;
        coordinatedBroadcastLeadId = candidateLead.id;
      } else {
        await runParallelGroupReview(effectiveTargetRoom, cleanedTopic, {
          ...(candidateLead && !isAutoConjuredHostPersona(candidateLead)
            ? { leadPersonaId: candidateLead.id }
            : {}),
        });
        return;
      }
    }

    // Group routing:
    // - Explicit `@Member` routes to that member (via their direct room) and updates sticky `activePersonaId`.
    // - Without `@`: active/paused pipeline coordinates via Lead; otherwise sticks to `activePersonaId`
    //   so subsequent messages keep talking to the last `@`-mentioned member without burning all-member tokens.
    if (!isDraftTurn && effectiveTargetRoom && isGroup && !coordinatedBroadcastLeadId) {
      const mentionedMember = resolveExplicitMentionInGroupClient(
        effectiveTargetRoom,
        text,
        rooms,
      );
      if (mentionedMember) {
        if (steerContinuation && mentionedMember.id !== effectiveTargetRoom.activePersonaId) {
          steerContinuation = false;
        }
      } else {
        const pausedForThisGroup =
          pausedSquadRecord?.groupRoomId === effectiveTargetRoom.id
            ? pausedSquadRecord
            : getPausedSquadRecordForRoom(effectiveTargetRoom.id);
        const defaultTarget = resolveGroupDefaultSpeakerClient(effectiveTargetRoom, {
          hasPausedRecord: pausedForThisGroup?.groupRoomId === effectiveTargetRoom.id,
          liveLeadPersonaId: pausedForThisGroup?.leadPersonaId,
        });
        if (defaultTarget.persona) {
          explicitLeadPersonaId = defaultTarget.persona.id;
        } else if (defaultTarget.shouldAutoHost) {
          shouldAutoHostGroup = true;
        }
        if (
          defaultTarget.isPipelineCoordinated &&
          !steerContinuation &&
          (pausedForThisGroup?.groupRoomId === effectiveTargetRoom.id ||
            Boolean(effectiveTargetRoom.squadState))
        ) {
          const updatedWithFollowUp = await recordSquadFollowUpForGroup(effectiveTargetRoom, text);
          if (updatedWithFollowUp) {
            effectiveTargetRoom = updatedWithFollowUp;
            upsertFreshRoom(updatedWithFollowUp);
          }
          if (pausedForThisGroup?.groupRoomId === effectiveTargetRoom.id) {
            steerContinuation = true;
          }
        }
      }
    }

    const disabledContextPlugins: string[] = [];
    if (!uiPlugins["persona-mention"]) disabledContextPlugins.push("persona-mention-summary");
    if (!uiPlugins["squad-board"]) disabledContextPlugins.push("squad-dispatch");
    if (!uiPlugins.scheduler) disabledContextPlugins.push("scheduler");

    // If user was viewing an older segment, snap back to active segment cleanly
    if (
      !isDraftTurn &&
      effectiveTargetRoom &&
      viewingSegmentRoomId === effectiveTargetRoom.id &&
      viewingSegmentId &&
      nextSegId &&
      viewingSegmentId !== effectiveTargetRoom.activeSegmentId
    ) {
      await loadRoomMessages(effectiveTargetRoom.id);
    }

    const streamController = new AbortController();
    const clientRunId = createClientRunId();
    let currentRunId = clientRunId;
    activeStreamAbortRef.current = streamController;
    activeTurnRoomIdRef.current = targetRoomForTurn?.id || "";
    activeTurnRunIdRef.current = clientRunId;

    if (targetRoomForTurn?.id) {
      liveRoomRunIdsRef.current[targetRoomForTurn.id] = clientRunId;
      clearUnreadRoomStatus(targetRoomForTurn.id);
      setLiveRoomTurnStatuses((prev) =>
        prev[targetRoomForTurn.id] === "typing"
          ? prev
          : { ...prev, [targetRoomForTurn.id]: "typing" },
      );
      markLiveRoomTurnStarted(targetRoomForTurn.id);
      setBackgroundRunningRoomIds((prev) =>
        prev.includes(targetRoomForTurn.id) ? prev : [...prev, targetRoomForTurn.id],
      );
    }

    setSending(true);
    setStopping(false);
    setStreamingText("");
    setStreamingSteps([]);
    setLiveTaskPlan(null);
    setPendingApprovals([]);
    setStreamingPersona(null);
    setStreamingStartedAt(Date.now());
    if (overrideText === undefined) {
      setDraftTextForKey(sourceDraftKey, "");
    }
    if (overrideAttachments === undefined) {
      setDraftAttachmentsForKey(sourceDraftKey, []);
    }

    if (targetRoomForTurn) {
      setLastRewindByRoom((prev) => {
        if (!prev[targetRoomForTurn.id]) return prev;
        const copy = { ...prev };
        delete copy[targetRoomForTurn.id];
        return copy;
      });
    }

    const displayContent = text || (outgoingAttachments ? `发送了 ${outgoingAttachments.length} 个附件` : "");
    const activeModelLabel = health
      ? health.llm.mode === "demo" ||
        ((health.llm.mode === "ninerouter" ||
          health.llm.mode === "zengate" ||
          health.llm.mode === "ollama" ||
          health.llm.mode === "openai-compatible") &&
          (!health.llm.baseUrl || !health.llm.hasApiKey))
        ? "demo"
        : health.llm.model
      : undefined;
    const tempId = `temp_${Date.now()}`;
    const optimisticMsg: ChatMessage = {
      id: tempId,
      segmentId: targetRoomForTurn?.activeSegmentId || "seg_001",
      role: "user",
      content: displayContent,
      attachments: outgoingAttachments,
      createdAt: new Date().toISOString(),
      estimatedTokens: 0,
      meta: {
        kind: "normal",
        ...(activeModelLabel ? { model: activeModelLabel } : {}),
      },
    };

    if (!isDraftTurn && effectiveTargetRoom) {
      delete pendingRoomNoticesRef.current[effectiveTargetRoom.id];
      const baseMsgs = syncedMessagesBeforeSend ?? messages;
      setMessages([...baseMsgs.filter((m) => m.meta?.kind !== "client_notice"), optimisticMsg]);
    } else {
      setDraftNotices([]);
      setMessages([optimisticMsg]);
    }

    const prevLastMsgId = !isDraftTurn
      ? (syncedMessagesBeforeSend ?? messages)[(syncedMessagesBeforeSend ?? messages).length - 1]?.id || ""
      : "";

    let targetRoomId = effectiveTargetRoom?.id || "";
    let handledTerminalEvent = false;
    let localStreamedText = "";
    const pendingAutoExecuteSquadRef: {
      current: {
        plan: SquadPlanSpec;
        recordKey: string;
        room: VirtualRoom;
      } | null;
    } = { current: null };
    const pendingAutoReviewRef: {
      current: {
        groupRoom: VirtualRoom;
        topic: string;
        memberPersonaIds: string[];
        memberFocusById: Record<string, string>;
        leadPersonaId?: string;
      } | null;
    } = { current: null };

    const restoreFailedInput = () => {
      const restoreKey = getComposerDraftKey(targetRoomId, !targetRoomId);
      if (!localStreamedText.trim() && text) {
        setDraftTextForKey(restoreKey, text);
      }
      if (!localStreamedText.trim() && outgoingAttachments && outgoingAttachments.length > 0) {
        setDraftAttachmentsForKey(restoreKey, outgoingAttachments);
      }
    };

    const dedup = (list: ChatMessage[]) => {
      const seen = new Set<string>();
      return list.filter((m) => {
        if (seen.has(m.id)) return false;
        seen.add(m.id);
        return true;
      });
    };

    const isDetached = () => detachedStreamsRef.current.has(streamController);

    const handlers = {
      onRunStarted: (ev: { runId: string; roomId: string | null }) => {
        currentRunId = ev.runId;
        if (targetRoomId) {
          liveRoomRunIdsRef.current[targetRoomId] = ev.runId;
        }
        if (!isDetached() && activeStreamAbortRef.current === streamController) {
          activeTurnRunIdRef.current = ev.runId;
        }
      },
      onRoomCreated: (newRoom: VirtualRoom) => {
        targetRoomId = newRoom.id;
        liveRoomRunIdsRef.current[newRoom.id] = currentRunId;
        upsertFreshRoom(newRoom);
        setLiveRoomTurnStatuses((prev) => ({ ...prev, [newRoom.id]: "typing" }));
        markLiveRoomTurnStarted(newRoom.id);
        setBackgroundRunningRoomIds((prev) =>
          prev.includes(newRoom.id) ? prev : [...prev, newRoom.id],
        );
        if (isDetached()) return;
        activeTurnRoomIdRef.current = newRoom.id;
        skipNextLoadRoomIdRef.current = newRoom.id;
        pendingSegmentRestoreRef.current = null;
        if (newRoom.personas[0]) {
          setStreamingPersona(newRoom.personas[0]);
          setPersonas((prev) =>
            prev.some((p) => p.id === newRoom.personas[0].id)
              ? prev
              : [...prev, newRoom.personas[0]],
          );
        }
        setDraftMode(false);
        setViewingSegmentRoomId(newRoom.id);
        setActiveRoomId(newRoom.id);
        setLiveTaskPlan((prev) =>
          prev && !prev.roomId ? { ...prev, roomId: newRoom.id } : prev,
        );
      },
      onSpeakerResolved: (persona: Persona, updatedRoom: VirtualRoom) => {
        upsertFreshRoom(updatedRoom);
        setPersonas((prev) =>
          prev.some((p) => p.id === persona.id)
            ? prev.map((p) => (p.id === persona.id ? persona : p))
            : [...prev, persona],
        );
        if (isDetached()) return;
        setStreamingPersona(persona);
      },
      onPersonaInitialized: (persona: Persona, updatedRoom: VirtualRoom) => {
        upsertFreshRoom(updatedRoom);
        setPersonas((prev) =>
          prev.some((p) => p.id === persona.id)
            ? prev.map((p) => (p.id === persona.id ? persona : p))
            : [...prev, persona],
        );
      },
      onLlmSwitched: (ev: LlmSwitchedEvent) => {
        applyLlmSwitchedEvent(ev);
      },
      onStepUpsert: (step: ExecutionStep) => {
        if (isDetached()) return;
        upsertStreamStep(step);
      },
      onPlanUpdate: (steps: TaskPlanStep[]) => {
        if (isDetached()) return;
        setLiveTaskPlan({
          roomId: targetRoomId,
          steps,
          phase: "running",
        });
      },
      onPermissionRequest: (req: PendingApprovalRequest) => {
        if (isDetached()) return;
        setPendingApprovals((prev) =>
          prev.some((p) => p.requestId === req.requestId) ? prev : [...prev, req],
        );
      },
      onPermissionResolved: (ev: { requestId: string }) => {
        if (isDetached()) return;
        setPendingApprovals((prev) => prev.filter((p) => p.requestId !== ev.requestId));
      },
      onDelta: (delta: string) => {
        localStreamedText += delta;
        if (isDetached()) return;
        setStreamingText((prev) => prev + delta);
      },
      onAborted: async (ev: {
        roomId: string;
        partialSaved: boolean;
        userMessage?: ChatMessage;
        assistantMessage?: ChatMessage;
        restoredUserText?: string;
        restoredAttachments?: ChatAttachment[];
        room?: VirtualRoom;
      }) => {
        handledTerminalEvent = true;
        if (targetRoomId) {
          const isSuperseded =
            Boolean(liveRoomRunIdsRef.current[targetRoomId]) &&
            liveRoomRunIdsRef.current[targetRoomId] !== currentRunId;
          if (!isSuperseded) {
            clearLiveRoomTurnStatus(targetRoomId);
          }
          invalidateRoomMessagesCache(targetRoomId);
        }
        if (ev.room) {
          upsertFreshRoom(ev.room);
        }
        if (isDetached()) return;
        clearStopFallbackTimer();
        finalizeLiveTaskPlan(targetRoomId, "stopped");
        if (ev.partialSaved && ev.userMessage && ev.assistantMessage) {
          loadSeqRef.current += 1;
          setMessages((prev) => {
            const nextMsgs = dedup([
              ...prev.filter((m) => m.id !== tempId),
              ev.userMessage!,
              ev.assistantMessage!,
            ]);
            if (
              targetRoomId &&
              !nextSegIdRef.current &&
              viewingSegmentRoomIdRef.current === targetRoomId
            ) {
              const segId = ev.room?.activeSegmentId || roomsRef.current.find((r) => r.id === targetRoomId)?.activeSegmentId || "";
              if (segId) {
                cacheRoomSegmentWindow(targetRoomId, {
                  segmentId: segId,
                  previousSegmentId: paginationMetaRef.current.oldestPrevSegId,
                  nextSegmentId: null,
                  messages: nextMsgs,
                  hasMoreOlder: paginationMetaRef.current.hasMoreOlderMessages,
                  nextBeforeTs: paginationMetaRef.current.olderCursor?.beforeTs ?? null,
                  nextBeforeId: paginationMetaRef.current.olderCursor?.beforeId ?? null,
                });
              }
            }
            return nextMsgs;
          });
        } else {
          // Aborted during thinking before any text emitted -> remove optimistic bubble & restore input
          // only when the server explicitly provides `restoredUserText` (user Stop, not force-abort on delete/clear).
          setMessages((prev) => prev.filter((m) => m.id !== tempId));
          const restored = ev.restoredUserText;
          const restoreKey = getComposerDraftKey(targetRoomId, !targetRoomId);
          if (restored && !isSystemSquadDispatchText(restored)) {
            setDraftTextForKey(restoreKey, restored);
          }
          if (ev.restoredAttachments && ev.restoredAttachments.length > 0) {
            setDraftAttachmentsForKey(restoreKey, ev.restoredAttachments);
          }
        }
      },
      onDone: async (res: {
        userMessage: ChatMessage;
        assistantMessage: ChatMessage;
        rollover: {
          triggered: boolean;
          fromSegmentId?: string;
          toSegmentId?: string;
          topicSummary?: string;
        };
        room: VirtualRoom;
        plan?: TaskPlanStep[];
        trace: TurnTrace;
      }) => {
        handledTerminalEvent = true;
        const isSupersededOnDone =
          Boolean(liveRoomRunIdsRef.current[res.room.id]) &&
          liveRoomRunIdsRef.current[res.room.id] !== currentRunId;
        if (!isSupersededOnDone) {
          clearLiveRoomTurnStatus(res.room.id);
        }
        invalidateRoomMessagesCache(res.room.id);
        if (res.room.kind === "group" && res.assistantMessage?.personaId) {
          const replyPid = res.assistantMessage.personaId;
          for (const r of roomsRef.current) {
            if (
              r.kind === "direct" &&
              (r.primaryPersonaId === replyPid || r.personas[0]?.id === replyPid)
            ) {
              invalidateRoomMessagesCache(r.id);
            }
          }
          void api
            .listRooms()
            .then((listed) => {
              reconcileFreshRoomList(listed.rooms);
              setPersonas(listed.personas);
            })
            .catch(() => {});
        }

        upsertFreshRoom(res.room);
        // Sync any newly conjured group host persona into personas registry state
        if (res.room.personas.length > 0) {
          setPersonas((prev) => {
            const byId = new Map(prev.map((p) => [p.id, p]));
            for (const p of res.room.personas) {
              byId.set(p.id, p);
            }
            return Array.from(byId.values());
          });
        }
        setTraces((prev) => [res.trace, ...prev].slice(0, 30));

        if (isDetached()) return;
        clearStopFallbackTimer();
        finalizeLiveTaskPlan(res.room.id, "completing", res.plan);
        loadSeqRef.current += 1;

        if (res.rollover.triggered && targetRoomId) {
          const freshSeg = await api.getMessages(targetRoomId);
          cacheRoomSegmentWindow(targetRoomId, freshSeg);
          setMessages((prev) =>
            dedup([
              ...prev.filter((m) => m.id !== tempId),
              ...freshSeg.messages,
              res.userMessage,
              res.assistantMessage,
            ]),
          );
          syncSegmentPaginationState(targetRoomId, freshSeg);
        } else {
          setMessages((prev) => {
            const nextMsgs = dedup([
              ...prev.filter((m) => m.id !== tempId),
              res.userMessage,
              res.assistantMessage,
            ]);
            if (
              targetRoomId &&
              !nextSegIdRef.current &&
              viewingSegmentRoomIdRef.current === targetRoomId
            ) {
              cacheRoomSegmentWindow(targetRoomId, {
                segmentId: res.room.activeSegmentId,
                previousSegmentId: paginationMetaRef.current.oldestPrevSegId,
                nextSegmentId: null,
                messages: nextMsgs,
                hasMoreOlder: paginationMetaRef.current.hasMoreOlderMessages,
                nextBeforeTs: paginationMetaRef.current.olderCursor?.beforeTs ?? null,
                nextBeforeId: paginationMetaRef.current.olderCursor?.beforeId ?? null,
              });
            }
            return nextMsgs;
          });
        }
        api
          .listTrails()
          .then((t) => setTrails(t.trails))
          .catch(() => {});

        // If Lead emitted a Task Map plan with `autoExecute: true` (either fresh manual-group dispatch
        // or merge replan), OR emitted a focused `tedcub-review` discussion plan, schedule seamless
        // execution right after `finally` releases `sending`.
        if (uiPlugins["squad-board"] && isGroup && res.assistantMessage?.content) {
          const parsedAuto = extractSquadPlanFromMessage(res.assistantMessage.content, language);
          const autoKey = `${res.room.id}:${res.assistantMessage.id}`;
          const speakerPersonaId =
            res.assistantMessage.personaId || res.room.activePersonaId || explicitLeadPersonaId;
          const latestRooms = roomsRef.current;
          const speakerIsManager = Boolean(
            speakerPersonaId && isManagerRoom(findDirectRoomForPersona(latestRooms, speakerPersonaId)),
          );
          const hasOtherManagersInGroup = res.room.personas.some(
            (p) =>
              p.id !== speakerPersonaId &&
              isManagerRoom(findDirectRoomForPersona(latestRooms, p.id)),
          );
          if (
            parsedAuto.plan &&
            parsedAuto.plan.autoExecute &&
            speakerIsManager &&
            !hasOtherManagersInGroup &&
            !getSquadDispatchRecord(autoKey)
          ) {
            pendingAutoExecuteSquadRef.current = {
              plan: parsedAuto.plan,
              recordKey: autoKey,
              room: res.room,
            };
          } else {
            const parsedReview = extractGroupReviewFromMessage(
              res.assistantMessage.content,
              language,
            );
            if (parsedReview.reviewPlan) {
              const leadIdForReview =
                coordinatedBroadcastLeadId ||
                explicitLeadPersonaId ||
                res.assistantMessage.personaId ||
                res.room.activePersonaId;
              const targets = resolveGroupReviewTargets(
                res.room,
                parsedReview.reviewPlan,
                leadIdForReview,
              );
              pendingAutoReviewRef.current = {
                groupRoom: res.room,
                topic: parsedReview.reviewPlan.topic,
                memberPersonaIds: targets.memberPersonaIds,
                memberFocusById: targets.memberFocusById,
                leadPersonaId: leadIdForReview,
              };
            }
          }
        }
        const hasImmediateAutoFollowup = Boolean(
          pendingAutoExecuteSquadRef.current || pendingAutoReviewRef.current,
        );
        if (!isSupersededOnDone) {
          recordMarkedRunId(currentRunId);
          if (!hasImmediateAutoFollowup) {
            markUnreadRoomStatus(res.room.id, "awaiting_reply");
          }
        }
      },
      onError: async (msg: string) => {
        handledTerminalEvent = true;
        if (targetRoomId) {
          const isSuperseded =
            Boolean(liveRoomRunIdsRef.current[targetRoomId]) &&
            liveRoomRunIdsRef.current[targetRoomId] !== currentRunId;
          if (!isSuperseded) {
            clearLiveRoomTurnStatus(targetRoomId);
            if (!currentRunId || !markedTerminalRunIdsRef.current.has(currentRunId)) {
              recordMarkedRunId(currentRunId);
              markUnreadRoomStatus(targetRoomId, "error");
            }
          }
          invalidateRoomMessagesCache(targetRoomId);
        }
        if (isDetached()) return;
        clearStopFallbackTimer();
        finalizeLiveTaskPlan(targetRoomId, "stopped");
        if (targetRoomId) {
          try {
            const latestSeg = await api.getMessages(targetRoomId);
            cacheRoomSegmentWindow(targetRoomId, latestSeg);
            const pendingNotices = pendingRoomNoticesRef.current[targetRoomId] || [];
            setMessages(
              pendingNotices.length > 0
                ? [...latestSeg.messages, ...pendingNotices]
                : latestSeg.messages,
            );
            syncSegmentPaginationState(targetRoomId, latestSeg);
          } catch {
            setMessages((prev) => prev.filter((m) => m.id !== tempId));
          }
        } else {
          setMessages((prev) => prev.filter((m) => m.id !== tempId));
        }
        restoreFailedInput();
        appendSystemNotice(
          `发送失败：${msg}`,
          targetRoomId || undefined,
          currentRunId ? `run_err:${currentRunId}` : undefined,
        );
      },
    };

    try {
      if (isDraftTurn) {
        const chosenDraftPreset = draftAuthPreset || undefined;
        setDraftAuthPreset(null);
        await api.sendDraftMessageStream(displayContent, handlers, {
          attachments: outgoingAttachments,
          signal: streamController.signal,
          locale: language,
          runId: clientRunId,
          disabledContextPlugins:
            disabledContextPlugins.length > 0 ? disabledContextPlugins : undefined,
          authPreset: chosenDraftPreset,
        });
      } else if (effectiveTargetRoom) {
        await api.sendMessageStream(effectiveTargetRoom.id, displayContent, handlers, {
          personaId: explicitLeadPersonaId,
          attachments: outgoingAttachments,
          autoHostIfUnspecified: shouldAutoHostGroup,
          steerContinuation,
          signal: streamController.signal,
          locale: language,
          runId: clientRunId,
          disabledContextPlugins:
            disabledContextPlugins.length > 0 ? disabledContextPlugins : undefined,
        });
      }
      // If client aborted stream directly before receiving backend terminal event, reconcile cleanly
      if (!handledTerminalEvent && streamController.signal.aborted) {
        if (isDetached()) {
          return;
        }
        if (targetRoomId) {
          clearLiveRoomTurnStatus(targetRoomId);
          await loadRoomMessages(targetRoomId).catch(() => {});
        } else {
          setMessages((prev) => prev.filter((m) => m.id !== tempId));
        }
        if (!localStreamedText.trim()) {
          const restoreKey = getComposerDraftKey(targetRoomId, !targetRoomId);
          if (text) setDraftTextForKey(restoreKey, text);
          if (outgoingAttachments && outgoingAttachments.length > 0) {
            setDraftAttachmentsForKey(restoreKey, outgoingAttachments);
          }
        }
      } else if (!handledTerminalEvent && !streamController.signal.aborted) {
        if (isDetached()) return;
        if (targetRoomId) clearLiveRoomTurnStatus(targetRoomId);
        // Unexpected stream EOF (e.g. server hot-restart or transient disconnect) without terminal event
        if (targetRoomId) {
          try {
            const latestSeg = await api.getMessages(targetRoomId);
            cacheRoomSegmentWindow(targetRoomId, latestSeg);
            const pendingNotices = pendingRoomNoticesRef.current[targetRoomId] || [];
            setMessages(
              pendingNotices.length > 0
                ? [...latestSeg.messages, ...pendingNotices]
                : latestSeg.messages,
            );
            syncSegmentPaginationState(targetRoomId, latestSeg);
            const lastMsg = latestSeg.messages[latestSeg.messages.length - 1];
            const gotNewAssistantReply =
              lastMsg?.role === "assistant" && lastMsg.id !== prevLastMsgId;
            if (!gotNewAssistantReply) {
              restoreFailedInput();
              appendSystemNotice(
                "连接意外中断，未收到完整回复；已同步最新记录，可直接重试",
                targetRoomId,
              );
            }
          } catch {
            setMessages((prev) => prev.filter((m) => m.id !== tempId));
            restoreFailedInput();
            appendSystemNotice("与后端连接意外中断，刚才的消息已退回输入框", targetRoomId);
          }
        } else {
          setMessages((prev) => prev.filter((m) => m.id !== tempId));
          restoreFailedInput();
          appendSystemNotice("连接意外中断，未收到回复，内容已退回输入框");
        }
      }
    } catch (err) {
      if (!streamController.signal.aborted && !isDetached()) {
        if (targetRoomId) clearLiveRoomTurnStatus(targetRoomId);
        if (targetRoomId) {
          try {
            const latestSeg = await api.getMessages(targetRoomId);
            cacheRoomSegmentWindow(targetRoomId, latestSeg);
            const pendingNotices = pendingRoomNoticesRef.current[targetRoomId] || [];
            setMessages(
              pendingNotices.length > 0
                ? [...latestSeg.messages, ...pendingNotices]
                : latestSeg.messages,
            );
            syncSegmentPaginationState(targetRoomId, latestSeg);
            const lastMsg = latestSeg.messages[latestSeg.messages.length - 1];
            if (lastMsg?.role === "assistant" && lastMsg.id !== prevLastMsgId) {
              return;
            }
          } catch {
            setMessages((prev) => prev.filter((m) => m.id !== tempId));
          }
        } else {
          setMessages((prev) => prev.filter((m) => m.id !== tempId));
        }
        restoreFailedInput();
        appendSystemNotice(
          `发送失败：${(err as Error).message}`,
          targetRoomId || undefined,
          currentRunId ? `run_err:${currentRunId}` : undefined,
        );
      }
    } finally {
      if (activeStreamAbortRef.current === streamController) {
        clearStopFallbackTimer();
        activeStreamAbortRef.current = null;
        activeTurnRoomIdRef.current = "";
        activeTurnRunIdRef.current = "";
        setSending(false);
        setStopping(false);
        setStreamingText("");
        setStreamingSteps([]);
        setPendingApprovals([]);
        setStreamingPersona(null);
        setStreamingStartedAt(null);
        setLiveTaskPlan((prev) =>
          prev && (!prev.roomId || prev.roomId === targetRoomId) && prev.phase === "running"
            ? { ...prev, phase: "stopped" }
            : prev,
        );
        requestAnimationFrame(() => composerRef.current?.focus());
        if (pendingAutoExecuteSquadRef.current) {
          const toRun = pendingAutoExecuteSquadRef.current;
          pendingAutoExecuteSquadRef.current = null;
          window.setTimeout(() => {
            void handleExecuteSquadPlan(
              toRun.plan,
              toRun.plan.delegates,
              toRun.recordKey,
              toRun.plan.removeMembers,
              toRun.room,
            );
          }, 0);
        } else if (pendingAutoReviewRef.current) {
          const toReview = pendingAutoReviewRef.current;
          pendingAutoReviewRef.current = null;
          window.setTimeout(() => {
            void runParallelGroupReview(toReview.groupRoom, toReview.topic, {
              memberPersonaIds: toReview.memberPersonaIds,
              memberFocusById: toReview.memberFocusById,
              leadPersonaId: toReview.leadPersonaId,
              skipTopicMessage: true,
            });
          }, 0);
        }
      }
    }
  };

  // ==================== AI Conversation Control: Rewind / Undo / Continue / Regenerate ====================

  const handleRequestRewindToMessage = (msg: ChatMessage, mode: "after" | "before") => {
    if (!selectedRoom || sending || reviewRunning || Boolean(activeSquadLiveFlow)) return;
    const targetRoom = selectedRoom;
    setConfirmRewind({
      room: targetRoom,
      msg,
      mode,
      loadingPreview: true,
      files: [],
      selectedPaths: {},
    });
    void api
      .previewRewind(targetRoom.id, msg.id, mode)
      .then((res) => {
        const files = res.preview?.files || [];
        const initialSelected: Record<string, boolean> = {};
        for (const f of files) {
          if (f.reversible && !f.conflict) {
            initialSelected[f.path] = true;
          }
        }
        setConfirmRewind((cur) => {
          if (!cur || cur.room.id !== targetRoom.id || cur.msg.id !== msg.id) return cur;
          return {
            ...cur,
            loadingPreview: false,
            files,
            selectedPaths: initialSelected,
          };
        });
      })
      .catch(() => {
        setConfirmRewind((cur) => {
          if (!cur || cur.room.id !== targetRoom.id || cur.msg.id !== msg.id) return cur;
          return { ...cur, loadingPreview: false, files: [] };
        });
      });
  };

  const handleConfirmRewind = async () => {
    if (!confirmRewind || rewinding) return;
    if (sending || reviewRunning || Boolean(activeSquadLiveFlow)) return;
    const { room, msg, mode, files, selectedPaths } = confirmRewind;
    const roomId = room.id;
    const revertPaths = (files || [])
      .filter((f) => f.reversible && Boolean(selectedPaths?.[f.path]))
      .map((f) => f.path);
    setRewinding(true);
    try {
      const res = await api.rewindToMessage(roomId, msg.id, mode, revertPaths);
      invalidateRoomMessagesCache(roomId);
      cacheRoomSegmentWindow(roomId, res.segment);
      reconcileFreshRoomList(res.rooms);
      if (!draftModeRef.current && activeRoomIdRef.current === roomId) {
        setMessages(res.segment.messages);
        syncSegmentPaginationState(roomId, res.segment);
      }

      if (
        mode === "before" &&
        res.rewind.restoredInputText !== undefined
      ) {
        setDraftTextForKey(roomId, res.rewind.restoredInputText);
        setDraftAttachmentsForKey(roomId, res.rewind.restoredAttachments || []);
      }
      const fileRewind = res.rewind.fileRewind;
      if (fileRewind && fileRewind.revertedCount > 0) {
        const parts: string[] = [];
        if (fileRewind.restoredCount > 0) {
          parts.push(
            language === "en"
              ? `${fileRewind.restoredCount} restored`
              : `已还原 ${fileRewind.restoredCount} 个修改文件`,
          );
        }
        if (fileRewind.trashedCount > 0) {
          parts.push(
            language === "en"
              ? `${fileRewind.trashedCount} moved to Trash`
              : `已将 ${fileRewind.trashedCount} 个新建文件移入废纸篓`,
          );
        }
        toast.success(parts.join(" · "));
      }
      setConfirmRewind(null);
      requestAnimationFrame(() => composerRef.current?.focus());
    } catch (err) {
      setConfirmRewind(null);
      appendSystemNotice(`撤回失败：${(err as Error).message}`, roomId);
    } finally {
      setRewinding(false);
    }
  };

  const handleRevealRewindFile = async (filePath: string) => {
    try {
      const okNative = await shellBridge.revealInFileManager(filePath).catch(() => false);
      if (!okNative) {
        await api.revealArtifact(filePath);
      }
    } catch {
      // ignore if path no longer exists
    }
  };

  const handleContinueAborted = async (msg: ChatMessage) => {
    if (!selectedRoom || sending || reviewRunning || Boolean(activeSquadLiveFlow)) return;
    const isGroupRoom = selectedRoom.kind === "group" || selectedRoom.personas.length > 1;
    const continueBase =
      language === "en"
        ? "Please continue directly from where you stopped without repeating what was already output."
        : "请接着你刚才停止的位置继续说完，不要重复已经输出过的内容。";
    if (isGroupRoom && msg.personaName) {
      const lead = resolveGroupLeadPersonaClient(selectedRoom);
      const isSpecificNonLead =
        msg.personaId &&
        (!lead || lead.id !== msg.personaId) &&
        !msg.personaId.startsWith("persona_host_");
      if (isSpecificNonLead) {
        await handleSend(`@${msg.personaName} ${continueBase}`);
        return;
      }
    }
    await handleSend(continueBase);
  };

  // ==================== WeChat Actions ====================

  // 升职 / 降职（主管 ⇄ 员工）：老板专属手动动作；降职立即生效，升职先确认（套用权限管理中的新晋主管默认调度模式）。
  const applyManagerRank = useCallback(async (room: VirtualRoom, promote: boolean) => {
    try {
      const defaultManagerMode = health?.auth?.governance?.defaultManagerMode || "allow";
      const res = await api.updateRoomAuth(room.id, {
        capabilities: { orchestrate: promote ? defaultManagerMode : null },
      });
      if (res.room) {
        upsertFreshRoom(res.room);
      }
    } catch (err) {
      appendSystemNotice(`${promote ? "升职" : "降职"}失败：${(err as Error).message}`);
    }
  }, [health?.auth?.governance?.defaultManagerMode]);

  useEffect(() => {
    if (!pendingAiGuidePrompt || !draftMode || activeRoomId) return;
    const prompt = pendingAiGuidePrompt;
    setPendingAiGuidePrompt(null);
    void handleSend(prompt, [], undefined, { forceNewDraft: true });
  }, [pendingAiGuidePrompt, draftMode, activeRoomId]);

  useEffect(() => {
    if (!pendingRoomAutoSend || draftMode || activeRoomId !== pendingRoomAutoSend.roomId) return;
    const { prompt } = pendingRoomAutoSend;
    setPendingRoomAutoSend(null);
    void handleSend(prompt);
  }, [pendingRoomAutoSend, draftMode, activeRoomId]);

  const handleStartTokenCalibration = useCallback(async () => {
    const res = await api.openTokenCalibrator(language === "en" ? "en" : "zh-CN");
    if (sending || reviewRunning) {
      detachForegroundTurnToBackground();
    }
    setRooms(res.rooms);
    setPersonas(res.personas);
    setDraftMode(false);
    setDraftNotices([]);
    setActiveRail("chats");
    setActiveRoomId(res.room.id);
    loadComposerDraftForKey(res.room.id);
    void loadRoomMessages(res.room.id);
    setPendingRoomAutoSend({ roomId: res.room.id, prompt: res.prompt });
  }, [language, sending, reviewRunning]);

  useEffect(() => {
    registerManagerToggle((room) => {
      if (isManagerRoom(room)) {
        void applyManagerRank(room, false);
      } else {
        setConfirmPromoteRoom(room);
      }
    });
    return () => registerManagerToggle(null);
  }, [applyManagerRank]);

  useEffect(() => {
    syncManagerNames(rooms);
  }, [rooms]);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const id = (ev as CustomEvent<{ roomId?: string }>).detail?.roomId;
      if (id) handleSelectRoomRef.current?.(id);
    };
    window.addEventListener(OPEN_ROOM_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ROOM_EVENT, onOpen);
  }, []);
  useEffect(() => {
    handleSelectRoomRef.current = handleSelectRoom;
  });

  const handleTogglePin = async (room: VirtualRoom) => {
    const latestRoom = roomsRef.current.find((r) => r.id === room.id) || room;
    const prevPinned = Boolean(latestRoom.pinned);
    const prevPinnedAt = latestRoom.pinnedAt;
    const nextPinned = !prevPinned;
    const nextPinnedAt = nextPinned ? new Date().toISOString() : undefined;
    const token = ++pinMutationSeqRef.current;
    pendingPinByRoomRef.current[room.id] = { pinned: nextPinned, token };
    setRooms((prev) =>
      prev.map((r) =>
        r.id === room.id ? { ...r, pinned: nextPinned, pinnedAt: nextPinnedAt } : r,
      ),
    );
    try {
      const res = await api.updateRoom(room.id, { pinned: nextPinned });
      if (pendingPinByRoomRef.current[room.id]?.token === token) {
        delete pendingPinByRoomRef.current[room.id];
      }
      reconcileFreshRoomList(res.rooms);
    } catch (err) {
      if (pendingPinByRoomRef.current[room.id]?.token === token) {
        delete pendingPinByRoomRef.current[room.id];
        setRooms((prev) =>
          prev.map((r) =>
            r.id === room.id ? { ...r, pinned: prevPinned, pinnedAt: prevPinnedAt } : r,
          ),
        );
      }
      appendSystemNotice(`操作失败：${(err as Error).message}`);
    }
  };

  const handleTogglePreventSleep = useCallback(
    async (roomId: string, nextValue: boolean) => {
      setRooms((curr) =>
        curr.map((r) => (r.id === roomId ? { ...r, preventSleep: nextValue } : r)),
      );
      try {
        const res = await api.updateRoom(roomId, { preventSleep: nextValue });
        reconcileFreshRoomList(res.rooms);
      } catch (err) {
        setRooms((curr) =>
          curr.map((r) => (r.id === roomId ? { ...r, preventSleep: !nextValue } : r)),
        );
        appendSystemNotice(`防休眠开关保存失败：${(err as Error).message}`, roomId);
      }
    },
    [],
  );

  const cleanupRemovedRoomState = useCallback(
    (roomId: string) => {
      invalidateRoomMessagesCache(roomId);
      clearLastRewindForRoom(roomId);
      clearUnreadRoomStatus(roomId);
      clearLiveRoomTurnStatus(roomId);
      delete liveRoomRunIdsRef.current[roomId];
      delete pendingRoomNoticesRef.current[roomId];
      clearComposerDraftForKey(roomId);
    },
    [
      invalidateRoomMessagesCache,
      clearLastRewindForRoom,
      clearUnreadRoomStatus,
      clearLiveRoomTurnStatus,
      clearComposerDraftForKey,
    ],
  );

  const evacuateRemovedRoomsIfActive = useCallback(
    (removedIds: Set<string>, remainingRooms: VirtualRoom[]) => {
      const currentActiveRoomId = activeRoomIdRef.current;
      if (removedIds.has(currentActiveRoomId) || removedIds.has(activeTurnRoomIdRef.current)) {
        clearForegroundTurnState();
      }
      if (removedIds.has(currentActiveRoomId) && !draftModeRef.current) {
        const next = pickFirstVisibleRoom(remainingRooms, currentActiveRoomId);
        if (next) {
          clearUnreadRoomStatus(next.id);
          setActiveRoomId(next.id);
          setDraftMode(false);
          setDraftNotices([]);
          loadComposerDraftForKey(next.id);
        } else {
          handleStartDraft("", { skipDetach: true });
        }
      }
    },
    [
      clearForegroundTurnState,
      pickFirstVisibleRoom,
      clearUnreadRoomStatus,
      loadComposerDraftForKey,
      handleStartDraft,
    ],
  );

  const applyExternalRoomUpdated = useCallback(
    (updatedRoom: VirtualRoom) => {
      const prevRooms = roomsRef.current;
      const prevRoom = prevRooms.find((r) => r.id === updatedRoom.id) || undefined;
      const pendingPin = pendingPinByRoomRef.current[updatedRoom.id]?.pinned;
      const merged = mergeFreshRoomSnapshot(
        prevRoom,
        updatedRoom,
        pendingPin !== undefined ? { pendingPin } : undefined,
      );
      const nextRooms = prevRoom
        ? prevRooms.map((r) => (r.id === updatedRoom.id ? merged : r))
        : [merged, ...prevRooms];
      upsertFreshRoom(updatedRoom);
      if (merged.personas.length > 0) {
        setPersonas((prev) => {
          const byId = new Map(prev.map((p) => [p.id, p]));
          for (const p of merged.personas) byId.set(p.id, p);
          return Array.from(byId.values());
        });
      }
      if (merged.clearedTs && merged.clearedTs !== prevRoom?.clearedTs) {
        invalidateRoomMessagesCache(merged.id);
      }
      if (merged.archived && !prevRoom?.archived) {
        cleanupRemovedRoomState(merged.id);
        evacuateRemovedRoomsIfActive(new Set([merged.id]), nextRooms);
      }
    },
    [upsertFreshRoom, invalidateRoomMessagesCache, cleanupRemovedRoomState, evacuateRemovedRoomsIfActive],
  );

  const applyExternalRoomDeleted = useCallback(
    (roomId: string) => {
      const prevRooms = roomsRef.current;
      const deletedRoom = prevRooms.find((r) => r.id === roomId) || null;
      const nextRooms = prevRooms.filter((r) => r.id !== roomId);
      setRooms((prev) => (prev.some((r) => r.id === roomId) ? prev.filter((r) => r.id !== roomId) : prev));
      if (deletedRoom) {
        const deletedPersonaIds = new Set<string>();
        if (deletedRoom.primaryPersonaId) deletedPersonaIds.add(deletedRoom.primaryPersonaId);
        for (const p of deletedRoom.personas) deletedPersonaIds.add(p.id);
        if (deletedPersonaIds.size > 0) {
          const stillReferenced = new Set<string>();
          for (const r of nextRooms) {
            if (r.primaryPersonaId) stillReferenced.add(r.primaryPersonaId);
            for (const p of r.personas) stillReferenced.add(p.id);
          }
          setPersonas((prev) => {
            const filtered = prev.filter(
              (p) => !deletedPersonaIds.has(p.id) || p.inContacts === true || stillReferenced.has(p.id),
            );
            return filtered.length === prev.length ? prev : filtered;
          });
        }
      }
      cleanupRemovedRoomState(roomId);
      evacuateRemovedRoomsIfActive(new Set([roomId]), nextRooms);
    },
    [cleanupRemovedRoomState, evacuateRemovedRoomsIfActive],
  );

  const handleConfirmDeleteRoom = async () => {
    if (!confirmDeleteRoom || deletingRoom) return;
    const target = confirmDeleteRoom;
    setDeletingRoom(true);
    setDeleteRoomError(null);
    try {
      const res = await api.clearRoomChat(target.id);
      setConfirmDeleteRoom(null);
      setDeleteRoomError(null);
      setRooms(res.rooms);
      setPersonas(res.personas);
      cleanupRemovedRoomState(target.id);
      evacuateRemovedRoomsIfActive(new Set([target.id]), res.rooms);
    } catch (err) {
      setDeleteRoomError(
        language === "en"
          ? `Failed to delete chat: ${(err as Error).message}`
          : `删除失败：${(err as Error).message}`,
      );
    } finally {
      setDeletingRoom(false);
    }
  };

  const handleConfirmBatchDeleteRooms = async () => {
    if (!confirmBatchDeleteRooms || batchDeletingRooms) return;
    const { rooms: targets, onDone } = confirmBatchDeleteRooms;
    if (targets.length === 0) {
      setConfirmBatchDeleteRooms(null);
      return;
    }
    setBatchDeletingRooms(true);
    try {
      let latestRooms: VirtualRoom[] = rooms;
      const deletedIds = new Set<string>();
      for (const target of targets) {
        try {
          const res = await api.deleteRoom(target.id);
          latestRooms = res.rooms;
          deletedIds.add(target.id);
        } catch {
          // continue deleting remaining selected items cleanly
        }
      }
      setRooms(latestRooms);
      for (const rid of deletedIds) {
        cleanupRemovedRoomState(rid);
      }
      evacuateRemovedRoomsIfActive(deletedIds, latestRooms);
      setConfirmBatchDeleteRooms(null);
      onDone?.();
    } finally {
      setBatchDeletingRooms(false);
    }
  };

  const handleConfirmBatchCreateGroup = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!confirmBatchCreateGroup || batchCreatingGroup) return;
    const { personas: targetPersonas, onDone } = confirmBatchCreateGroup;
    const personaIds = Array.from(new Set(targetPersonas.map((p) => p.id).filter(Boolean)));
    if (personaIds.length === 0) {
      setConfirmBatchCreateGroup(null);
      return;
    }
    setBatchCreatingGroup(true);
    try {
      const created = await api.createGroup({
        name: batchGroupNameDraft.trim() || undefined,
        personaIds,
      });
      setRooms(created.rooms);
      if ((sending || reviewRunning) && created.room.id !== activeRoomId) {
        detachForegroundTurnToBackground();
      }
      clearUnreadRoomStatus(created.room.id);
      setDraftMode(false);
      setDraftNotices([]);
      setActiveRoomId(created.room.id);
      loadComposerDraftForKey(created.room.id);
      setMobileSidebarOpen(false);
      setConfirmBatchCreateGroup(null);
      setBatchGroupNameDraft("");
      onDone?.();
    } catch (err) {
      appendSystemNotice(
        language === "en"
          ? `Failed to create group: ${(err as Error).message}`
          : `建群失败：${(err as Error).message}`,
      );
    } finally {
      setBatchCreatingGroup(false);
    }
  };

  const handleConfirmBatchCleanContacts = async () => {
    if (!confirmBatchCleanContacts || batchCleaningContacts) return;
    const { rooms: targetRooms, personas: targetPersonas, onDone } = confirmBatchCleanContacts;
    if (targetRooms.length === 0 && targetPersonas.length === 0) {
      setConfirmBatchCleanContacts(null);
      return;
    }
    setBatchCleaningContacts(true);
    try {
      let latestRooms: VirtualRoom[] = rooms;
      let latestPersonas: Persona[] = personas;
      const removedRoomIds = new Set<string>();
      const removedPersonaIds = new Set<string>();

      for (const persona of targetPersonas) {
        try {
          const res = await api.unfollowPersona(persona.id);
          const remainingIds = new Set(res.rooms.map((r) => r.id));
          for (const r of latestRooms) {
            if (
              !remainingIds.has(r.id) ||
              (r.kind !== "group" &&
                (r.primaryPersonaId === persona.id || r.personas[0]?.id === persona.id))
            ) {
              removedRoomIds.add(r.id);
            }
          }
          latestRooms = res.rooms;
          latestPersonas = res.personas;
          removedPersonaIds.add(persona.id);
        } catch {
          // continue cleaning remaining items
        }
      }

      for (const group of targetRooms) {
        try {
          const res = await api.deleteRoom(group.id);
          latestRooms = res.rooms;
          removedRoomIds.add(group.id);
        } catch {
          // continue cleaning remaining items
        }
      }

      setRooms(latestRooms);
      setPersonas(latestPersonas);
      if (
        (selectedContact?.kind === "persona" && removedPersonaIds.has(selectedContact.id)) ||
        (selectedContact?.kind === "room" && removedRoomIds.has(selectedContact.id))
      ) {
        setSelectedContact(null);
      }
      for (const rid of removedRoomIds) {
        invalidateRoomMessagesCache(rid);
        clearLastRewindForRoom(rid);
        clearUnreadRoomStatus(rid);
        clearLiveRoomTurnStatus(rid);
        delete liveRoomRunIdsRef.current[rid];
        delete pendingRoomNoticesRef.current[rid];
        clearComposerDraftForKey(rid);
      }
      const currentActiveRoomId = activeRoomIdRef.current;
      if (
        removedRoomIds.has(currentActiveRoomId) ||
        removedRoomIds.has(activeTurnRoomIdRef.current)
      ) {
        clearForegroundTurnState();
      }
      if (removedRoomIds.has(currentActiveRoomId)) {
        const next = pickFirstVisibleRoom(latestRooms, currentActiveRoomId);
        if (next) {
          clearUnreadRoomStatus(next.id);
          setActiveRoomId(next.id);
          setDraftMode(false);
          setDraftNotices([]);
          loadComposerDraftForKey(next.id);
        } else {
          handleStartDraft("", { skipDetach: true });
        }
      }
      setConfirmBatchCleanContacts(null);
      onDone?.();
    } finally {
      setBatchCleaningContacts(false);
    }
  };

  const handleUnfollowPersona = async (persona: Persona) => {
    try {
      const res = await api.unfollowPersona(persona.id);
      const remainingIds = new Set(res.rooms.map((r) => r.id));
      const removedRoomIds = new Set<string>();
      for (const r of rooms) {
        if (
          !remainingIds.has(r.id) ||
          (r.kind !== "group" &&
            (r.primaryPersonaId === persona.id || r.personas[0]?.id === persona.id))
        ) {
          removedRoomIds.add(r.id);
        }
      }

      setRooms(res.rooms);
      setPersonas(res.personas);
      if (selectedContact?.kind === "persona" && selectedContact.id === persona.id) {
        setSelectedContact(null);
      }
      for (const rid of removedRoomIds) {
        invalidateRoomMessagesCache(rid);
        clearLastRewindForRoom(rid);
        clearUnreadRoomStatus(rid);
        clearLiveRoomTurnStatus(rid);
        delete liveRoomRunIdsRef.current[rid];
        delete pendingRoomNoticesRef.current[rid];
        clearComposerDraftForKey(rid);
      }
      const currentActiveRoomId = activeRoomIdRef.current;
      if (
        removedRoomIds.has(currentActiveRoomId) ||
        removedRoomIds.has(activeTurnRoomIdRef.current)
      ) {
        clearForegroundTurnState();
      }
      if (removedRoomIds.has(currentActiveRoomId)) {
        const next = pickFirstVisibleRoom(res.rooms, currentActiveRoomId);
        if (next) {
          clearUnreadRoomStatus(next.id);
          setActiveRoomId(next.id);
          setDraftMode(false);
          setDraftNotices([]);
          loadComposerDraftForKey(next.id);
        } else {
          handleStartDraft("", { skipDetach: true });
        }
      }
    } catch (err) {
      const msg =
        language === "en"
          ? `Failed to unfollow: ${(err as Error).message}`
          : `取消关注失败：${(err as Error).message}`;
      if (activeRailRef.current === "contacts") {
        throw new Error(msg);
      }
      appendSystemNotice(msg);
    }
  };

  const handleDissolveGroup = async (group: VirtualRoom) => {
    try {
      const res = await api.dissolveGroup(group.id);
      setRooms(res.rooms);
      setPersonas(res.personas);
      invalidateRoomMessagesCache(group.id);
      for (const rid of res.releasedRoomIds || []) {
        invalidateRoomMessagesCache(rid);
      }
      for (const m of group.personas) {
        const direct = res.rooms.find(
          (r) =>
            r.kind === "direct" &&
            (r.primaryPersonaId === m.id || r.personas[0]?.id === m.id),
        );
        if (direct) invalidateRoomMessagesCache(direct.id);
      }
      clearLastRewindForRoom(group.id);
      clearUnreadRoomStatus(group.id);
      clearLiveRoomTurnStatus(group.id);
      delete liveRoomRunIdsRef.current[group.id];
      delete pendingRoomNoticesRef.current[group.id];
      clearComposerDraftForKey(group.id);
      const currentActiveRoomId = activeRoomIdRef.current;
      if (currentActiveRoomId === group.id || activeTurnRoomIdRef.current === group.id) {
        clearForegroundTurnState();
      }
      if (currentActiveRoomId === group.id) {
        const next = pickFirstVisibleRoom(res.rooms);
        if (next) {
          clearUnreadRoomStatus(next.id);
          setActiveRoomId(next.id);
          setDraftMode(false);
          setDraftNotices([]);
          loadComposerDraftForKey(next.id);
        } else {
          handleStartDraft("", { skipDetach: true });
        }
      }
    } catch (err) {
      appendSystemNotice(`解散失败：${(err as Error).message}`);
    }
  };

  const handleAddPersonaToChat = async (targetRoom: VirtualRoom, personaId: string) => {
    try {
      const res = await api.addOrMergeMember(targetRoom.id, personaId);
      setRooms(res.rooms);
      if (res.alreadyMember) {
        return;
      }
      if (res.createdNewGroup) {
        if ((sending || reviewRunning) && res.room.id !== activeRoomId) {
          detachForegroundTurnToBackground();
        }
        clearUnreadRoomStatus(res.room.id);
        setDraftMode(false);
        setDraftNotices([]);
        setActiveRoomId(res.room.id);
        loadComposerDraftForKey(res.room.id);
      }
    } catch (err) {
      appendSystemNotice(`操作失败：${(err as Error).message}`);
    }
  };

  const handleBatchAddPersonasToChat = async (targetRoom: VirtualRoom, personaIds: string[]) => {
    const unique = Array.from(new Set(personaIds.filter(Boolean)));
    if (unique.length === 0) return;
    if (unique.length === 1) {
      await handleAddPersonaToChat(targetRoom, unique[0]);
      return;
    }
    try {
      if (targetRoom.kind !== "group") {
        const memberIds = Array.from(
          new Set([...targetRoom.personas.map((p) => p.id), ...unique]),
        );
        const created = await api.createGroup({ personaIds: memberIds });
        setRooms(created.rooms);
        if ((sending || reviewRunning) && created.room.id !== activeRoomId) {
          detachForegroundTurnToBackground();
        }
        clearUnreadRoomStatus(created.room.id);
        setDraftMode(false);
        setDraftNotices([]);
        setActiveRoomId(created.room.id);
        loadComposerDraftForKey(created.room.id);
      } else {
        let latestRooms = rooms;
        for (const pid of unique) {
          const res = await api.addOrMergeMember(targetRoom.id, pid);
          latestRooms = res.rooms;
        }
        setRooms(latestRooms);
      }
    } catch (err) {
      appendSystemNotice(`操作失败：${(err as Error).message}`);
    }
  };

  const workflowTargetGroup = useMemo(() => {
    if (!uiPlugins["squad-board"] || !selectedRoom || draftMode) return null;
    const latestRec = findLatestSquadRecordForRoom(selectedRoom.id);
    return resolveSquadWorkflowTargetGroup(selectedRoom, rooms, {
      preferredGroupRoomId: preferredSquadGroupId,
      latestRecordForActiveRoom: latestRec,
      liveSquadFlowsByGroup,
    });
  }, [uiPlugins, selectedRoom, draftMode, rooms, preferredSquadGroupId, liveSquadFlowsByGroup]);

  const hasActiveWorkflowForSelectedRoom = useMemo(() => {
    if (!uiPlugins["squad-board"] || !workflowTargetGroup) return false;
    const latestRec = findLatestSquadRecordForRoom(workflowTargetGroup.id);
    const liveFlow = liveSquadFlowsByGroup[workflowTargetGroup.id] || null;
    return hasGroupActiveWorkflow(workflowTargetGroup, latestRec, liveFlow);
  }, [uiPlugins, workflowTargetGroup, liveSquadFlowsByGroup]);

  // Keep unified Chat Info & Task Map tab titles/subtitles synced with active room & language,
  // and automatically hide the Task Map tab when the active chat has no AI-formed workflow.
  useEffect(() => {
    setRightPaneTabs((prev) => {
      let changed = false;
      const filtered = hasActiveWorkflowForSelectedRoom
        ? prev
        : prev.filter((tab) => {
            if (tab.id === SQUAD_BOARD_TAB_ID) {
              changed = true;
              return false;
            }
            return true;
          });
      const next = filtered.map((tab) => {
        if (tab.id === CHAT_INFO_TAB_ID) {
          const fresh = createChatInfoTab(selectedRoom, language);
          if (tab.title !== fresh.title || tab.subtitle !== fresh.subtitle) {
            changed = true;
            return { ...tab, title: fresh.title, subtitle: fresh.subtitle };
          }
        } else if (tab.id === SQUAD_BOARD_TAB_ID) {
          const fresh = createSquadBoardTab(workflowTargetGroup || selectedRoom, language);
          if (tab.title !== fresh.title || tab.subtitle !== fresh.subtitle) {
            changed = true;
            return { ...tab, title: fresh.title, subtitle: fresh.subtitle };
          }
        } else if (tab.id === SCHEDULER_TAB_ID) {
          const fresh = createSchedulerTab(selectedRoom, language);
          if (tab.title !== fresh.title || tab.subtitle !== fresh.subtitle) {
            changed = true;
            return { ...tab, title: fresh.title, subtitle: fresh.subtitle };
          }
        }
        return tab;
      });
      return changed ? next : prev;
    });
  }, [
    selectedRoom,
    workflowTargetGroup,
    hasActiveWorkflowForSelectedRoom,
    language,
  ]);

  useEffect(() => {
    if (!hasActiveWorkflowForSelectedRoom && activeRightTabId === SQUAD_BOARD_TAB_ID) {
      const remaining = rightPaneTabs.filter((tab) => tab.id !== SQUAD_BOARD_TAB_ID);
      setActiveRightTabId(remaining[0]?.id ?? null);
    }
  }, [hasActiveWorkflowForSelectedRoom, activeRightTabId, rightPaneTabs]);

  const handleOpenChatInfo = useCallback(() => {
    const tab = createChatInfoTab(selectedRoom, language);
    setRightPaneTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tab.id);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx], title: tab.title, subtitle: tab.subtitle };
        return copy;
      }
      return [...prev, tab];
    });
    setActiveRightTabId(tab.id);
    setRightPaneRevealSeq((n) => n + 1);
    setRightPaneOpen(true);
  }, [selectedRoom, language]);

  const handleToggleChatInfo = useCallback(() => {
    if (isChatInfoOpen) {
      handleCloseRightTab(CHAT_INFO_TAB_ID);
      return;
    }
    handleOpenChatInfo();
  }, [isChatInfoOpen, handleCloseRightTab, handleOpenChatInfo]);

  const handleOpenChatInfoForRename = useCallback(() => {
    handleOpenChatInfo();
    setChatInfoFocusNameSeq((n) => n + 1);
  }, [handleOpenChatInfo]);

  const handleOpenSquadBoard = useCallback(
    (targetGroupId?: string) => {
      if (!uiPlugins["squad-board"]) return;
      if (targetGroupId && targetGroupId !== activeRoomId) {
        setActiveRail("chats");
        setDraftMode(false);
        setActiveRoomId(targetGroupId);
      }
      const refRoom =
        (targetGroupId ? rooms.find((r) => r.id === targetGroupId) : null) || selectedRoom;
      const tab = createSquadBoardTab(refRoom, language);
      setRightPaneTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tab.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = { ...copy[idx], title: tab.title, subtitle: tab.subtitle };
          return copy;
        }
        return [...prev, tab];
      });
      setActiveRightTabId(tab.id);
      setRightPaneRevealSeq((n) => n + 1);
      setRightPaneOpen(true);
    },
    [uiPlugins, activeRoomId, rooms, selectedRoom, language],
  );

  const handleOpenWorkflowBoard = useCallback(
    (targetRoomId?: string) => {
      if (!uiPlugins["workflow-board"]) return;
      const refRoom =
        (targetRoomId ? rooms.find((r) => r.id === targetRoomId) : null) || selectedRoom;
      const tab = createWorkflowBoardTab(refRoom, language);
      setRightPaneTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tab.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = { ...copy[idx], title: tab.title, subtitle: tab.subtitle };
          return copy;
        }
        return [...prev, tab];
      });
      setActiveRightTabId(tab.id);
      setRightPaneRevealSeq((n) => n + 1);
      setRightPaneOpen(true);
    },
    [uiPlugins, rooms, selectedRoom, language],
  );

  const handleOpenScheduler = useCallback(
    (opts?: { mode?: ScheduledTaskMode; roomId?: string; taskId?: string }) => {
      if (!uiPlugins.scheduler) return;
      if (opts?.mode) {
        setSchedulerPreferredMode(opts.mode);
        setSchedulerPreferredModeSeq((n) => n + 1);
      }
      if (opts?.taskId) {
        setSchedulerFocusTaskId(opts.taskId);
        setSchedulerFocusTaskSeq((n) => n + 1);
      }
      const targetRoom =
        (opts?.roomId ? rooms.find((r) => r.id === opts.roomId) : null) ?? selectedRoom;
      const tab = createSchedulerTab(targetRoom, language);
      setRightPaneTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tab.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = { ...copy[idx], title: tab.title, subtitle: tab.subtitle };
          return copy;
        }
        return [...prev, tab];
      });
      setActiveRightTabId(tab.id);
      setRightPaneRevealSeq((n) => n + 1);
      setRightPaneOpen(true);
    },
    [uiPlugins.scheduler, rooms, selectedRoom, language],
  );

  const handleOpenIosSimulator = useCallback(() => {
    const tab = createIosSimulatorTab(language);
    setRightPaneTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tab.id);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx], title: tab.title, subtitle: tab.subtitle };
        return copy;
      }
      return [...prev, tab];
    });
    setActiveRightTabId(tab.id);
    setRightPaneRevealSeq((n) => n + 1);
    setRightPaneOpen(true);
  }, [language]);

  const handleIosSimulatorStatusChange = useCallback((next: IosSimulatorPluginStatus) => {
    setIosSimStatus(next);
    if (!next.enabled) {
      setRightPaneTabs((prevTabs) => {
        if (!prevTabs.some((t) => t.id === IOS_SIMULATOR_TAB_ID)) return prevTabs;
        const remaining = prevTabs.filter((t) => t.id !== IOS_SIMULATOR_TAB_ID);
        if (remaining.length === 0) {
          setActiveRightTabId(null);
        } else {
          setActiveRightTabId((curr) =>
            remaining.some((t) => t.id === curr) ? curr : remaining[0].id,
          );
        }
        return remaining;
      });
    }
  }, []);

  const handleToggleSchedulerFromRail = useCallback(() => {
    if (!uiPlugins.scheduler) return;
    if (isPreviewOpen && isSchedulerOpen) {
      handleCollapseRightPane();
      return;
    }
    handleOpenScheduler();
  }, [uiPlugins.scheduler, isPreviewOpen, isSchedulerOpen, handleCollapseRightPane, handleOpenScheduler]);

  const handleExecuteSquadPlan = async (
    plan: SquadPlanSpec,
    selectedDelegates: SquadDelegateSpec[],
    recordKey: string,
    selectedRemovals?: SquadRemoveSpec[],
    overrideSourceRoom?: VirtualRoom,
  ) => {
    const srcRoom = overrideSourceRoom ?? selectedRoom;
    if (!srcRoom) return;
    // Find the user's original message right before the Lead's proposal message AND capture
    // earlier 1-on-1 context excerpts so promoting a 1v1 chat to a group never feels truncated.
    const proposalMsgId = recordKey.includes(":") ? recordKey.split(":").slice(1).join(":") : "";
    let sourceTimeline = messages;
    if (srcRoom.kind !== "group" && hasMoreOlderMessages) {
      try {
        const wider = await api.getMessages(srcRoom.id, undefined, { limit: 100 });
        if (wider.messages.length >= messages.length) {
          sourceTimeline = wider.messages;
        }
      } catch {
        // Fallback cleanly to currently loaded messages
      }
    }

    let originalUserMessage: string | undefined;
    let originalUserIdx = -1;
    if (proposalMsgId) {
      const idx = sourceTimeline.findIndex((m) => m.id === proposalMsgId);
      const searchEnd = idx > 0 ? idx - 1 : sourceTimeline.length - 1;
      for (let i = searchEnd; i >= 0; i -= 1) {
        if (sourceTimeline[i].role === "user" && sourceTimeline[i].content.trim()) {
          originalUserMessage = sourceTimeline[i].content.trim();
          originalUserIdx = i;
          break;
        }
      }
    }
    if (!originalUserMessage) {
      for (let i = sourceTimeline.length - 1; i >= 0; i -= 1) {
        if (sourceTimeline[i].role === "user" && sourceTimeline[i].content.trim()) {
          originalUserMessage = sourceTimeline[i].content.trim();
          originalUserIdx = i;
          break;
        }
      }
    }

    const priorDirectExcerpts: GroupOriginExcerpt[] = [];
    if (srcRoom.kind !== "group" && originalUserIdx > 0) {
      const stripSquadFence = (raw: string) =>
        raw.replace(/```tedcub-squad[\s\S]*?```/g, "").trim();
      const rawPrior = sourceTimeline
        .slice(0, originalUserIdx)
        .filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim())
        .map((m): GroupOriginExcerpt | null => {
          const cleaned = m.role === "assistant" ? stripSquadFence(m.content) : m.content.trim();
          if (!cleaned) return null;
          return {
            role: m.role as "user" | "assistant",
            speakerName:
              m.role === "user"
                ? language === "en"
                  ? "Me"
                  : "我"
                : m.personaName || srcRoom.personas[0]?.name || srcRoom.name,
            content: cleaned.length > 800 ? `${cleaned.slice(0, 800)}…` : cleaned,
            createdAt: m.createdAt,
          };
        })
        .filter((item): item is GroupOriginExcerpt => Boolean(item));

      if (rawPrior.length <= 12) {
        priorDirectExcerpts.push(...rawPrior);
      } else {
        // Always preserve the very first 2 messages (initial prompt + reply) + most recent 10 turns
        priorDirectExcerpts.push(...rawPrior.slice(0, 2), ...rawPrior.slice(-10));
      }
    }

    const hadEarlierDirectHistory =
      srcRoom.kind !== "group" &&
      sourceTimeline.filter((m) => m.role === "user" && Boolean(m.content.trim())).length > 1;

    try {
      await executeShallowSquadDispatch({
        recordKey,
        sourceRoom: srcRoom,
        originalUserMessage,
        hadEarlierDirectHistory,
        priorDirectExcerpts,
        plan,
        selectedDelegates,
        selectedRemovals,
        existingPersonas: personas,
        callbacks: {
          locale: language,
          onRoomsAndPersonasUpdated: (nextRooms, nextPersonas) => {
            setRooms(nextRooms);
            setPersonas(nextPersonas);
          },
          onFocusGroup: (groupRoom) => {
            clearLastRewindForRoom(srcRoom.id);
            clearLastRewindForRoom(groupRoom.id);
            setActiveRail("chats");
            setDraftMode(false);
            setDraftNotices([]);
            if (groupRoom.id !== activeRoomIdRef.current) {
              setViewingSegmentRoomId(null);
              setOldestPrevSegId(null);
              setHasMoreOlderMessages(false);
              setOlderCursor(null);
              setNextSegId(null);
              setViewingSegmentId(null);
              setViewingSegmentTopic(undefined);
              loadComposerDraftForKey(groupRoom.id);
            }
            setPreferredSquadGroupId(groupRoom.id);
            setActiveRoomId(groupRoom.id);
            // Open the Task Map tab automatically when a squad actually starts running
            if (selectedDelegates.length > 0 && uiPlugins["squad-board"]) {
              const tab = createSquadBoardTab(groupRoom, language);
              setRightPaneTabs((prev) => {
                const idx = prev.findIndex((t) => t.id === tab.id);
                if (idx >= 0) {
                  const copy = [...prev];
                  copy[idx] = { ...copy[idx], title: tab.title, subtitle: tab.subtitle };
                  return copy;
                }
                return [...prev, tab];
              });
              setActiveRightTabId(tab.id);
              setRightPaneOpen(true);
            }
          },
          onGroupMessagesUpdated: async (groupRoomId) => {
            invalidateRoomMessagesCache(groupRoomId);
            const isActiveForegroundTurn =
              activeTurnRoomIdRef.current === groupRoomId &&
              Boolean(activeStreamAbortRef.current);
            if (
              !draftModeRef.current &&
              activeRoomIdRef.current === groupRoomId &&
              !steerInterruptInProgressRef.current &&
              !isActiveForegroundTurn
            ) {
              await loadRoomMessages(groupRoomId).catch(() => {});
            }
          },
          onSystemNotice: (msg, roomId) => {
            appendSystemNotice(msg, roomId);
          },
        },
      });
    } catch (err) {
      appendSystemNotice(
        language === "en"
          ? `Team dispatch failed: ${(err as Error).message}`
          : `群聊分派失败：${(err as Error).message}`,
        srcRoom.id,
      );
    }
  };

  const handleResumeSquadFlow = useCallback(
    async (recordKey: string, mode: "with_latest" | "skip_current") => {
      try {
        await resumeSquadFlow({
          recordKey,
          mode,
          allRooms: rooms,
          existingPersonas: personas,
          callbacks: {
            locale: language,
            onRoomsAndPersonasUpdated: (nextRooms, nextPersonas) => {
              setRooms(nextRooms);
              setPersonas(nextPersonas);
            },
            onFocusGroup: (groupRoom) => {
              setActiveRail("chats");
              setDraftMode(false);
              setDraftNotices([]);
              if (groupRoom.id !== activeRoomIdRef.current) {
                loadComposerDraftForKey(groupRoom.id);
              }
              setActiveRoomId(groupRoom.id);
            },
            onGroupMessagesUpdated: async (groupRoomId) => {
              invalidateRoomMessagesCache(groupRoomId);
              const isActiveForegroundTurn =
                activeTurnRoomIdRef.current === groupRoomId &&
                Boolean(activeStreamAbortRef.current);
              if (
                !draftModeRef.current &&
                activeRoomIdRef.current === groupRoomId &&
                !steerInterruptInProgressRef.current &&
                !isActiveForegroundTurn
              ) {
                await loadRoomMessages(groupRoomId).catch(() => {});
              }
            },
            onSystemNotice: (msg, roomId) => {
              appendSystemNotice(msg, roomId);
            },
          },
        });
      } catch (err) {
        appendSystemNotice(
          language === "en"
            ? `Failed to resume flow: ${(err as Error).message}`
            : `恢复群流程失败：${(err as Error).message}`,
        );
      }
    },
    [rooms, personas, language, invalidateRoomMessagesCache, loadRoomMessages, appendSystemNotice],
  );

  const handleAbandonSquadFlow = useCallback(
    (groupRoomId: string) => {
      abandonSquadFlow(groupRoomId, language);
      setPausedSquadRecord(null);
    },
    [language],
  );

  const handleCreateAndAddPersona = async (
    targetRoom: VirtualRoom,
    payload: { name: string; bio: string; avatar: string },
  ) => {
    try {
      const created = await api.createPersona({
        name: payload.name,
        avatar: payload.avatar,
        role: payload.bio ? payload.bio.slice(0, 18) : "协作搭档",
        bio: payload.bio,
        systemPrompt: payload.bio
          ? `你是「${payload.name}」。${payload.bio}`
          : `你是「${payload.name}」，直接、清晰地参与对话协作。`,
        inContacts: false,
      });
      setPersonas((prev) => [...prev, created.persona]);
      await handleAddPersonaToChat(targetRoom, created.persona.id);
    } catch (err) {
      appendSystemNotice(`创建失败：${(err as Error).message}`);
    }
  };

  const handleRemoveGroupMember = async (roomId: string, personaId: string) => {
    try {
      const res = await api.removeGroupMember(roomId, personaId);
      setRooms(res.rooms);
    } catch (err) {
      appendSystemNotice((err as Error).message, roomId);
    }
  };

  const handleUpdateGroupMeta = async (
    roomId: string,
    payload: { name?: string; sharedBrief?: string },
  ) => {
    try {
      const res = await api.updateRoom(roomId, payload);
      setRooms(res.rooms);
      if (payload.name !== undefined) {
        const updatedRoom = res.rooms.find((r) => r.id === roomId);
        if (updatedRoom && (updatedRoom.kind || "direct") === "direct") {
          const primaryId = updatedRoom.primaryPersonaId || updatedRoom.personas[0]?.id;
          const nextName = payload.name.trim();
          if (primaryId && nextName) {
            setPersonas((prev) =>
              prev.map((p) =>
                p.id === primaryId ? { ...p, name: nextName, profileInitialized: true } : p,
              ),
            );
          }
        }
      }
    } catch (err) {
      appendSystemNotice(`更新失败：${(err as Error).message}`, roomId);
    }
  };

  const handleOpenPersonaDirectMessage = async (
    persona: Persona,
    options?: { observeOnly?: boolean; groupRoomId?: string },
  ) => {
    const contextGroupId =
      options?.groupRoomId ||
      (selectedRoom && (selectedRoom.kind === "group" || selectedRoom.personas.length > 1)
        ? selectedRoom.id
        : undefined);
    const isTempGroupPersona =
      persona.inContacts !== true &&
      (persona.id.startsWith("persona_host_") ||
        (persona.systemPrompt || "").includes("<!-- tedcub:squad-delegate -->"));
    const effectiveObserveOnly = Boolean(
      options?.observeOnly || (isTempGroupPersona && Boolean(contextGroupId)),
    );
    if (contextGroupId) {
      setPreferredSquadGroupId(contextGroupId);
    }

    // If already in this persona's direct chat (and not archived), simply focus composer
    if (
      selectedRoom &&
      !selectedRoom.archived &&
      selectedRoom.kind !== "group" &&
      (selectedRoom.primaryPersonaId === persona.id || selectedRoom.personas[0]?.id === persona.id)
    ) {
      setActiveRail("chats");
      setDraftMode(false);
      requestAnimationFrame(() => composerRef.current?.focus());
      return;
    }

    // Fast-path 0ms switch: if an unarchived direct room already exists locally, switch synchronously
    // instead of blocking the UI on a redundant openDirectChat round-trip.
    const existingDirect = roomsRef.current.find(
      (r) =>
        !r.archived &&
        r.kind !== "group" &&
        (r.primaryPersonaId === persona.id || r.personas[0]?.id === persona.id),
    );
    const matchesExistingCleanly = Boolean(
      existingDirect &&
        (effectiveObserveOnly
          ? !contextGroupId ||
            existingDirect.parentGroupId === contextGroupId ||
            existingDirect.userInitiatedDirect
          : existingDirect.userInitiatedDirect && !existingDirect.parentGroupId),
    );
    if (existingDirect && matchesExistingCleanly) {
      handleSelectRoom(existingDirect.id);
      if (!effectiveObserveOnly) {
        requestAnimationFrame(() => composerRef.current?.focus());
      }
      return;
    }

    try {
      const res = await api.openDirectChat(persona.id, {
        observeOnly: effectiveObserveOnly,
        groupRoomId: contextGroupId,
      });
      // If the persona's direct chat was hidden ("不显示"), automatically restore it when messaging!
      if (res.room.archived) {
        const unhidden = await api.updateRoom(res.room.id, { archived: false });
        setRooms(unhidden.rooms);
      } else {
        setRooms(res.rooms);
      }
      setPersonas(res.personas);
      handleSelectRoom(res.room.id);
      loadComposerDraftForKey(res.room.id);
      if (!effectiveObserveOnly) {
        requestAnimationFrame(() => composerRef.current?.focus());
      }
    } catch (err) {
      const msg =
        language === "en"
          ? `Failed to open direct chat: ${(err as Error).message}`
          : `打开私聊失败：${(err as Error).message}`;
      if (activeRailRef.current === "contacts" || Boolean(profilePersona)) {
        throw new Error(msg);
      }
      appendSystemNotice(msg);
    }
  };

  const handleOpenContactRoom = async (room: VirtualRoom) => {
    try {
      if (room.archived) {
        const res = await api.updateRoom(room.id, { archived: false });
        setRooms(res.rooms);
      }
      handleSelectRoom(room.id);
    } catch (err) {
      const msg =
        language === "en"
          ? `Failed to open chat: ${(err as Error).message}`
          : `打开会话失败：${(err as Error).message}`;
      if (activeRailRef.current === "contacts") {
        throw new Error(msg);
      }
      appendSystemNotice(msg);
    }
  };

  const handleCreateContactPersona = async (payload: {
    name: string;
    bio: string;
    avatar: string;
  }) => {
    try {
      const isEn = language === "en";
      const created = await api.createPersona({
        name: payload.name,
        avatar: payload.avatar,
        role: payload.bio ? payload.bio.slice(0, 24) : isEn ? "AI Partner" : "协作搭档",
        bio: payload.bio,
        systemPrompt: isEn
          ? payload.bio
            ? `You are ${payload.name}. ${payload.bio} Communicate directly, naturally, and concisely in English.`
            : `You are ${payload.name}. Communicate directly, naturally, and concisely in English.`
          : payload.bio
            ? `你是「${payload.name}」。${payload.bio}`
            : `你是「${payload.name}」，直接、清晰地参与对话协作。`,
        inContacts: true,
      });
      setPersonas((prev) => [...prev, created.persona]);
      setSelectedContact({ kind: "persona", id: created.persona.id });
    } catch (err) {
      const msg =
        language === "en"
          ? `Failed to create partner: ${(err as Error).message}`
          : `创建失败：${(err as Error).message}`;
      throw new Error(msg);
    }
  };

  const handleSavePersonaProfile = async (
    personaId: string,
    payload: { name: string; avatar: string; bio: string; role?: string },
  ) => {
    try {
      const res = await api.updatePersona(personaId, payload);
      setRooms(res.rooms);
      const list = await api.listPersonas();
      setPersonas(list.personas);
      setProfilePersona((prev) => (prev && prev.id === res.persona.id ? res.persona : prev));
    } catch (err) {
      throw new Error(`保存失败：${(err as Error).message}`);
    }
  };

  const handleTogglePersonaContacts = async (persona: Persona, nextInContacts: boolean) => {
    try {
      const res = await api.setPersonaInContacts(persona.id, nextInContacts);
      setRooms(res.rooms);
      setPersonas(res.personas);
      setProfilePersona((prev) => (prev && prev.id === res.persona.id ? res.persona : prev));
    } catch (err) {
      throw new Error(
        language === "en"
          ? `Failed to update Contacts: ${(err as Error).message}`
          : `更新通讯录失败：${(err as Error).message}`,
      );
    }
  };

  const handleOpenOriginRoom = (sourceRoomId: string, leadPersonaId?: string) => {
    const existing = rooms.find((r) => r.id === sourceRoomId && !r.archived);
    if (existing) {
      void handleOpenContactRoom(existing);
      return;
    }
    const leadPersona = leadPersonaId ? personas.find((p) => p.id === leadPersonaId) : null;
    if (leadPersona) {
      void handleOpenPersonaDirectMessage(leadPersona);
      return;
    }
    const archivedRoom = rooms.find((r) => r.id === sourceRoomId);
    if (archivedRoom) {
      void handleOpenContactRoom(archivedRoom);
    }
  };

  // Seamless 50-item keyset lazy loading & segment navigation (no 24h day cutoff)
  const handleLoadOlderSegment = useCallback(async () => {
    if (!selectedRoom || loadingOlderMessages) return;
    const reqRoomId = selectedRoom.id;
    if (olderCursor) {
      setLoadingOlderMessages(true);
      try {
        const older = await api.getMessages(reqRoomId, undefined, {
          beforeTs: olderCursor.beforeTs,
          beforeId: olderCursor.beforeId ?? undefined,
          limit: 50,
        });
        if (draftModeRef.current || activeRoomIdRef.current !== reqRoomId) return;
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          const uniqueOlder = older.messages.filter((m) => !seen.has(m.id));
          const merged = [...uniqueOlder, ...prev];
          const existingCache = roomMessagesCacheRef.current.get(reqRoomId);
          if (existingCache) {
            cacheRoomSegmentWindow(reqRoomId, {
              ...existingCache,
              messages: merged,
              hasMoreOlder: Boolean(older.hasMoreOlder),
              nextBeforeTs: older.nextBeforeTs ?? null,
              nextBeforeId: older.nextBeforeId ?? null,
              previousSegmentId: older.previousSegmentId,
            });
          }
          return merged;
        });
        setHasMoreOlderMessages(Boolean(older.hasMoreOlder));
        setOlderCursor(
          older.hasMoreOlder && older.nextBeforeTs != null
            ? { beforeTs: older.nextBeforeTs, beforeId: older.nextBeforeId ?? null }
            : null,
        );
        setOldestPrevSegId(older.previousSegmentId);
      } finally {
        setLoadingOlderMessages(false);
      }
      return;
    }
    if (!oldestPrevSegId) return;
    setLoadingOlderMessages(true);
    try {
      const older = await api.getMessages(reqRoomId, oldestPrevSegId);
      if (draftModeRef.current || activeRoomIdRef.current !== reqRoomId) return;
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const uniqueOlder = older.messages.filter((m) => !seen.has(m.id));
        return [...uniqueOlder, ...prev];
      });
      setOldestPrevSegId(older.previousSegmentId);
      setHasMoreOlderMessages(Boolean(older.previousSegmentId));
    } finally {
      setLoadingOlderMessages(false);
    }
  }, [selectedRoom, loadingOlderMessages, olderCursor, oldestPrevSegId]);

  const handleLoadNextSegment = async () => {
    if (!selectedRoom || !nextSegId) return;
    if (nextSegId === selectedRoom.activeSegmentId) {
      await loadRoomMessages(selectedRoom.id);
      return;
    }
    await loadRoomMessages(selectedRoom.id, nextSegId);
  };

  const handleBackToLatestSegment = async () => {
    if (!selectedRoom) return;
    await loadRoomMessages(selectedRoom.id);
  };

  const handleJumpToSegment = async (
    segmentId: string,
    topicSummary?: string,
    messageId?: string,
  ) => {
    if (!selectedRoom) return;
    if (segmentId === selectedRoom.activeSegmentId) {
      // Prefer continuous multi-segment active window; only switch to single-segment load
      // if the targeted message is older than the latest 50-item window.
      const loaded = await loadRoomMessages(selectedRoom.id);
      if (messageId && loaded && !loaded.messages.some((m) => m.id === messageId)) {
        await loadRoomMessages(selectedRoom.id, segmentId, topicSummary);
      }
    } else {
      await loadRoomMessages(selectedRoom.id, segmentId, topicSummary);
    }
    if (messageId) {
      flashHighlightMessage(messageId);
    }
  };

  const handleJumpToSearchMessage = async (
    roomId: string,
    segmentId: string,
    messageId: string,
  ) => {
    const alreadyInRoom = roomId === activeRoomId && !draftMode;
    if (alreadyInRoom) {
      setActiveRail("chats");
      clearUnreadRoomStatus(roomId);
      setMobileSidebarOpen(false);
      if (!messages.some((m) => m.id === messageId)) {
        const curRoom = rooms.find((r) => r.id === roomId);
        if (curRoom && segmentId === curRoom.activeSegmentId) {
          const loaded = await loadRoomMessages(roomId);
          if (loaded && !loaded.messages.some((m) => m.id === messageId)) {
            await loadRoomMessages(roomId, segmentId);
          }
        } else {
          await loadRoomMessages(roomId, segmentId);
        }
      }
      flashHighlightMessage(messageId);
      return;
    }
    handleSelectRoom(roomId);
    pendingSegmentRestoreRef.current = { roomId, segmentId, messageId };
    flashHighlightMessage(messageId);
  };

  const handleForceRollover = async () => {
    if (!selectedRoom) return;
    const roomId = selectedRoom.id;
    try {
      const res = await api.forceRollover(roomId);
      invalidateRoomMessagesCache(roomId);
      cacheRoomSegmentWindow(roomId, res.segment);
      upsertFreshRoom(res.room);
      setMessages((prev) => {
        const seen = new Set<string>();
        return [...prev, ...res.segment.messages].filter((m) => {
          if (seen.has(m.id)) return false;
          seen.add(m.id);
          return true;
        });
      });
      syncSegmentPaginationState(roomId, res.segment);
    } catch (err) {
      const msg = `切段失败：${(err as Error).message}`;
      if (showSettingsWindow) {
        throw new Error(msg);
      }
      appendSystemNotice(msg, roomId);
    }
  };

  const roomArtifactSuggestions = useMemo<SuggestedArtifactItem[]>(() => {
    const seen = new Set<string>();
    const list: SuggestedArtifactItem[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const arts = extractArtifactsFromMessage(messages[i]);
      for (const art of arts) {
        if (!seen.has(art.path)) {
          seen.add(art.path);
          list.push({ path: art.path, label: art.label });
          if (list.length >= 6) return list;
        }
      }
    }
    if (selectedRoom) {
      for (const asset of [...selectedRoom.assets].reverse()) {
        if (asset.kind === "file" && !seen.has(asset.location)) {
          seen.add(asset.location);
          list.push({ path: asset.location, label: asset.label });
          if (list.length >= 6) return list;
        }
      }
    }
    // Same-source cross-room recent file fallback from backend room.assets (newest first)
    const sortedRooms = [...rooms].sort(
      (a, b) => Date.parse(b.updatedAt || "") - Date.parse(a.updatedAt || ""),
    );
    for (const r of sortedRooms) {
      if (selectedRoom && r.id === selectedRoom.id) continue;
      for (const asset of [...(r.assets || [])].reverse()) {
        if (asset.kind === "file" && !seen.has(asset.location)) {
          seen.add(asset.location);
          list.push({ path: asset.location, label: asset.label });
          if (list.length >= 6) return list;
        }
      }
    }
    return list;
  }, [messages, selectedRoom, rooms]);

  const roomMediaItems = useMemo(
    () =>
      !draftMode && activeRoomId && messagesRoomId === activeRoomId
        ? extractRoomMediaSequence(messages)
        : [],
    [messages, draftMode, activeRoomId, messagesRoomId],
  );

  const rightPaneQuickPanels = useMemo<RightPaneQuickPanelItem[]>(() => {
    const items: RightPaneQuickPanelItem[] = [];
    const isEn = language === "en";
    if (selectedRoom) {
      const isGroup = selectedRoom.kind === "group" || selectedRoom.personas.length > 1;
      items.push({
        pluginId: CHAT_INFO_PLUGIN_ID,
        title: isEn ? (isGroup ? "Group Info" : "Chat Details") : isGroup ? "聊天信息" : "聊天详情",
        subtitle: isEn ? "Members & chat settings" : "成员管理与会话设置",
      });
    }
    if (uiPlugins["squad-board"] && selectedRoom && hasActiveWorkflowForSelectedRoom) {
      const targetLive = workflowTargetGroup
        ? liveSquadFlowsByGroup[workflowTargetGroup.id]
        : undefined;
      const targetPhase = targetLive?.phase || workflowTargetGroup?.squadState?.phase;
      items.push({
        pluginId: SQUAD_BOARD_PLUGIN_ID,
        title: isEn ? "Task Map" : "任务脑图",
        subtitle: isEn ? "Main task & member progress" : "主任务与成员分工进度",
        badge:
          targetPhase === "dispatching" || targetPhase === "assembling" || targetPhase === "summarizing"
            ? isEn
              ? "Active"
              : "推进中"
            : targetPhase === "paused"
              ? isEn
                ? "Paused"
                : "已暂停"
              : undefined,
      });
    }
    if (uiPlugins["workflow-board"] && selectedRoom) {
      const targetProjId =
        isWorkflowSubRoom(selectedRoom) && selectedRoom.parentGroupId
          ? selectedRoom.parentGroupId
          : selectedRoom.id;
      const projRuns = workflowRuns.filter((r) => r.projectRoomId === targetProjId);
      const hasHumanGate = projRuns.some(
        (r) =>
          (r.status === "waiting_gate" && r.activeGate?.humanOnly) ||
          r.status === "awaiting_final_review",
      );
      const activeCount = projRuns.filter(
        (r) =>
          r.status === "running" ||
          r.status === "waiting_gate" ||
          r.status === "awaiting_final_review" ||
          r.status === "paused",
      ).length;
      items.push({
        pluginId: WORKFLOW_BOARD_PLUGIN_ID,
        title: isEn ? "Workflow" : "研发工作流",
        subtitle: isEn
          ? "5-stage pipeline, worktrees & review gates"
          : "5 阶段流水线 · 审阅返修与总审",
        badge: hasHumanGate
          ? isEn
            ? "Action needed"
            : "待拍板"
          : activeCount > 0
            ? isEn
              ? `${activeCount} active`
              : `${activeCount} 进行中`
            : undefined,
      });
    }
    if (uiPlugins.scheduler) {
      const unreadExp = scheduleIndicator?.unreadExpiredCount ?? 0;
      const todayTotal = scheduleIndicator?.todayCount ?? 0;
      items.push({
        pluginId: SCHEDULER_PLUGIN_ID,
        title: isEn ? "Schedules" : "定时提醒与执行",
        subtitle: isEn ? "Notify memos & AI actions" : "定时提醒记事 · 唤醒角色执行",
        badge:
          unreadExp > 0
            ? isEn
              ? `${unreadExp} attention`
              : `${unreadExp} 待处理`
            : todayTotal > 0
              ? isEn
                ? `${todayTotal} today`
                : `今日 ${todayTotal}`
              : undefined,
      });
    }
    if (iosSimStatus?.enabled) {
      items.push({
        pluginId: IOS_SIMULATOR_PLUGIN_ID,
        title: isEn ? "iOS Simulator" : "iOS 模拟器",
        subtitle: isEn ? "On-demand · Auto-off on close" : "按需启停 · 关标签自动关机",
        badge: iosSimStatus.running
          ? isEn
            ? "Live"
            : "运行中"
          : undefined,
      });
    }
    return items;
  }, [
    selectedRoom,
    uiPlugins,
    hasActiveWorkflowForSelectedRoom,
    workflowTargetGroup,
    liveSquadFlowsByGroup,
    language,
    scheduleIndicator,
    iosSimStatus,
    workflowRuns,
  ]);

  const handleToggleArtifactDrawer = useCallback(() => {
    if (rightPaneOpen) {
      handleCollapseRightPane();
      return;
    }
    setRightPaneOpen(true);
  }, [rightPaneOpen, handleCollapseRightPane]);

  // Global shortcuts: Cmd+\ or Cmd+Shift+\ toggles between Left Sidebar and Right Pane;
  // Cmd/Ctrl + (= / + / - / 0) scales UI & chat typography cleanly without cluttering chat chrome.
  useEffect(() => {
    const showFontScaleHud = (scale: number) => {
      const pct = formatFontScalePercent(scale);
      const px = formatChatBodyFontPx(scale);
      toast(`${t("general.fontSize.shortcutHud")} ${pct}% · ${t("general.fontSize.bodyLabel")} ${px}px`, {
        id: "tedcub-font-scale-hud",
        duration: 1300,
      });
    };

    const onFontScaleEvent = (ev: Event) => {
      const action = (ev as CustomEvent<{ action?: "increase" | "decrease" | "reset" }>).detail?.action;
      if (action === "increase") {
        showFontScaleHud(stepFontScale(1));
      } else if (action === "decrease") {
        showFontScaleHud(stepFontScale(-1));
      } else if (action === "reset") {
        resetFontScale();
        showFontScaleHud(DEFAULT_FONT_SCALE);
      }
    };

    const onLayoutKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (e.key === "\\" && canToggleRightPane) {
        e.preventDefault();
        handleToggleArtifactDrawer();
        return;
      }
      if (
        e.key === "=" ||
        e.key === "+" ||
        e.code === "Equal" ||
        e.code === "NumpadAdd"
      ) {
        e.preventDefault();
        showFontScaleHud(stepFontScale(1));
        return;
      }
      if (
        e.key === "-" ||
        e.key === "_" ||
        e.code === "Minus" ||
        e.code === "NumpadSubtract"
      ) {
        e.preventDefault();
        showFontScaleHud(stepFontScale(-1));
        return;
      }
      if (!e.shiftKey && (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0")) {
        e.preventDefault();
        resetFontScale();
        showFontScaleHud(DEFAULT_FONT_SCALE);
      }
    };

    window.addEventListener("tedcub:font-scale", onFontScaleEvent);
    window.addEventListener("keydown", onLayoutKeyDown);
    return () => {
      window.removeEventListener("tedcub:font-scale", onFontScaleEvent);
      window.removeEventListener("keydown", onLayoutKeyDown);
    };
  }, [canToggleRightPane, handleToggleArtifactDrawer, stepFontScale, resetFontScale, t]);

  const handleLeftDividerResizeStart = useCallback(() => {
    dragStartWidthRef.current = effectiveLeftWidth;
    setResizingPanel("left");
  }, [effectiveLeftWidth]);

  const handleLeftDividerResize = useCallback(
    (delta: number) => {
      setLeftSidebarWidth(clampLeftWidth(dragStartWidthRef.current + delta));
    },
    [clampLeftWidth],
  );

  const handleRightDividerResizeStart = useCallback(() => {
    dragStartWidthRef.current = effectiveRightWidth;
    setResizingPanel("right");
  }, [effectiveRightWidth]);

  const handleRightDividerResize = useCallback(
    (delta: number) => {
      setRightDrawerWidth(clampRightWidth(dragStartWidthRef.current + delta));
    },
    [clampRightWidth],
  );

  const handleDividerResizeEnd = useCallback(() => {
    setResizingPanel(null);
  }, []);

  // When observing a hidden temporary group spoke room (not shown in the outer left sidebar),
  // expose a crisp `← 返回群聊` jump target in the ChatStage header so the user is never stranded
  // even when the right pane is collapsed.
  const observeReturnGroup = useMemo<{ id: string; name: string } | null>(() => {
    if (draftMode || !selectedRoom || selectedRoom.kind === "group" || selectedRoom.personas.length > 1) {
      return null;
    }
    // Workflow stage sub-rooms may hang under either a `direct` project room or a `group` room.
    if (isWorkflowSubRoom(selectedRoom) && selectedRoom.parentGroupId) {
      const parent = rooms.find((r) => r.id === selectedRoom.parentGroupId && !r.archived);
      if (parent) return { id: parent.id, name: parent.name };
    }
    const activeGroups = rooms.filter(
      (r) => !r.archived && (r.kind === "group" || r.personas.length > 1),
    );
    if (activeGroups.length === 0) return null;
    const primary =
      selectedRoom.personas.find((p) => p.id === selectedRoom.primaryPersonaId) ||
      selectedRoom.personas[0];
    if (!primary) return null;

    const isHiddenChild =
      Boolean(selectedRoom.parentGroupId) &&
      activeGroups.some((g) => g.id === selectedRoom.parentGroupId);
    const isHiddenTempSpoke =
      primary.inContacts !== true &&
      (isEphemeralSquadPersona(primary) || isAutoConjuredHostPersona(primary)) &&
      (activeGroups.some((g) => g.personas.some((p) => p.id === primary.id)) ||
        !selectedRoom.userInitiatedDirect);

    if (!isHiddenChild && !isHiddenTempSpoke) {
      return null;
    }
    const containsPrimary = (g: VirtualRoom) => g.personas.some((p) => p.id === primary.id);
    if (preferredSquadGroupId) {
      const preferred = activeGroups.find(
        (g) => g.id === preferredSquadGroupId && containsPrimary(g),
      );
      if (preferred) return { id: preferred.id, name: preferred.name };
    }
    const latestRec = findLatestSquadRecordForRoom(selectedRoom.id);
    if (latestRec?.groupRoomId) {
      const recGroup = activeGroups.find((g) => g.id === latestRec.groupRoomId);
      if (recGroup) return { id: recGroup.id, name: recGroup.name };
    }
    const matching = activeGroups
      .filter(containsPrimary)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (matching.length > 0) {
      return { id: matching[0].id, name: matching[0].name };
    }
    if (selectedRoom.parentGroupId) {
      const parent = activeGroups.find((g) => g.id === selectedRoom.parentGroupId);
      if (parent) return { id: parent.id, name: parent.name };
    }
    return null;
  }, [draftMode, selectedRoom, rooms, preferredSquadGroupId]);

  const activeInteractivePrompt = useMemo(() => {
    if (draftMode || !selectedRoom || nextSegId || reviewRunning) {
      return null;
    }
    if (sending || activeSquadLiveFlow) {
      if (
        activeSquadLiveFlow?.interactivePrompt &&
        !dismissedPromptIds[activeSquadLiveFlow.interactivePrompt.id]
      ) {
        return activeSquadLiveFlow.interactivePrompt;
      }
      if (
        liveInteractivePrompt &&
        liveInteractivePrompt.roomId === selectedRoom.id &&
        !dismissedPromptIds[liveInteractivePrompt.prompt.id]
      ) {
        return liveInteractivePrompt.prompt;
      }
      return null;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role === "system") continue;
      if (m.role === "assistant" && m.meta?.interactivePrompt) {
        const prompt = m.meta.interactivePrompt;
        if (!dismissedPromptIds[prompt.id]) {
          return prompt;
        }
        break;
      }
      // Latest non-system message has no LLM-emitted prompt -> fall through to squad breakpoint check
      break;
    }
    if (
      liveInteractivePrompt &&
      liveInteractivePrompt.roomId === selectedRoom.id &&
      !dismissedPromptIds[liveInteractivePrompt.prompt.id]
    ) {
      return liveInteractivePrompt.prompt;
    }

    // Chat-native squad breakpoint confirmation: reuse Tedcub's existing bottom InteractivePromptTray
    // instead of adding redundant top or sidebar banners!
    if (pausedSquadRecord && (pausedSquadRecord.phase === "paused" || pausedSquadRecord.phase === "error")) {
      const bpId = `squad_bp:${pausedSquadRecord.key}:${pausedSquadRecord.updatedAt}`;
      if (dismissedPromptIds[bpId]) return null;
      const isEn = language === "en";
      const isErrorHalt = pausedSquadRecord.phase === "error";
      const pausedIdx = pausedSquadRecord.pausedAtIndex ?? 0;
      const pausedMember = pausedIdx >= 0 ? pausedSquadRecord.members[pausedIdx] : undefined;
      const isGroupRoom = selectedRoom.kind === "group" || selectedRoom.personas.length > 1;
      const isInMemberChat =
        !isGroupRoom &&
        Boolean(pausedMember?.subRoomId && pausedMember.subRoomId === selectedRoom.id);
      const canSkip = pausedIdx >= 0 && pausedIdx < pausedSquadRecord.members.length;
      const doneCount = pausedSquadRecord.members.filter((m) => m.status === "done").length;
      const totalCount = pausedSquadRecord.members.length;
      const memberLabel = pausedMember?.personaName || (isEn ? "next member" : "下一位成员");
      const errDetail = pausedMember?.error || pausedMember?.statusReason;

      const questionText = isInMemberChat
        ? isEn
          ? `Team flow paused at ${memberLabel}. Sync your latest result here and continue the rest of the team?`
          : `群协作已在「${memberLabel}」处暂停，是否带当前最新结果继续推进后续成员？`
        : pausedIdx === -1
          ? isEn
            ? `All members finished (${doneCount}/${totalCount}). Let the Lead wrap up and summarize now?`
            : `全部成员已完成（${doneCount}/${totalCount}），是否立即由主控汇总收尾？`
          : isErrorHalt
            ? isEn
              ? `${memberLabel} halted${errDetail ? ` (${errDetail})` : ""}. How would you like to proceed?`
              : `「${memberLabel}」执行中断${errDetail ? `（${errDetail}）` : ""}，接下来怎么处理？`
            : isEn
              ? `${doneCount}/${totalCount} done. Continue automatically with ${memberLabel}?`
              : `已完成 ${doneCount}/${totalCount}，是否继续由「${memberLabel}」接棒推进？`;

      const options: InteractivePromptPayload["questions"][number]["options"] = [
        {
          id: "resume",
          label: isErrorHalt
            ? isEn
              ? `Retry ${memberLabel} & continue`
              : `重试「${memberLabel}」并继续`
            : isInMemberChat
              ? isEn
                ? "Sync latest & continue flow"
                : "带新结果继续后续流程"
              : pausedIdx === -1
                ? isEn
                  ? "Yes, run Lead wrap-up"
                  : "是，由主控汇总收尾"
                : isEn
                  ? `Yes, continue with ${memberLabel}`
                  : `是，继续由「${memberLabel}」接棒`,
          description: isEn
            ? "Resumes from exact breakpoint without re-running completed steps"
            : "从当前断点无损续跑，不重跑已完成成员",
          recommended: true,
        },
      ];

      if (canSkip) {
        options.push({
          id: "skip",
          label: isEn ? `Skip ${memberLabel}` : `跳过「${memberLabel}」直接下一棒`,
          description: isEn
            ? "Mark this step skipped and hand off to the next member"
            : "跳过当前节点，交给后续成员继续",
        });
      }

      options.push({
        id: "abandon",
        label: isEn ? "No, stay in normal chat" : "先到这里，转回普通聊天",
        description: isEn
          ? "End this auto-pipeline cleanly; you can chat normally anytime"
          : "结束本轮自动流水线，直接在下方正常对话即可",
      });

      const promptPayload: InteractivePromptPayload = {
        id: bpId,
        source: "harness-pi",
        title: isErrorHalt
          ? isEn
            ? "Pipeline Halted"
            : "流程异常停机"
          : isEn
            ? `Progress ${doneCount}/${totalCount}`
            : `进度 ${doneCount}/${totalCount} · 断点确认`,
        questions: [
          {
            id: "squad_bp_action",
            kind: options.length === 2 ? "confirm" : "single",
            question: questionText,
            options,
            allowCustom: false,
          },
        ],
      };
      return promptPayload;
    }
    return null;
  }, [
    draftMode,
    selectedRoom,
    nextSegId,
    sending,
    activeSquadLiveFlow,
    reviewRunning,
    messages,
    dismissedPromptIds,
    liveInteractivePrompt,
    pausedSquadRecord,
    language,
  ]);

  const handleSubmitInteractivePrompt = useCallback(
    async (
      formattedReply: string,
      detail?: { promptId: string; selectedOptionIds: string[]; customText?: string },
    ) => {
      if (detail?.promptId?.startsWith("inflight_resume:")) {
        const picked = detail.selectedOptionIds[0];
        const custom = (detail.customText || "").trim();
        if (picked === "dismiss" && !custom) {
          if (activeInteractivePrompt) {
            const promptId = activeInteractivePrompt.id;
            setDismissedPromptIds((prev) => {
              if (prev[promptId]) return prev;
              const next = { ...prev, [promptId]: true };
              saveDismissedPromptIds(next);
              return next;
            });
          }
          return;
        }
        if (picked === "continue" && !custom) {
          const resumeMsg =
            language === "en"
              ? "Please continue from the interrupted checkpoint above and complete the remaining work without repeating what was already done."
              : "请从上面的中断断点继续完成剩余部分，无需重复已完成的内容。";
          await handleSend(resumeMsg, []);
          return;
        }
        if (custom) {
          await handleSend(custom, []);
          return;
        }
      }
      if (detail?.promptId?.startsWith("squad_bp:") && pausedSquadRecord) {
        const picked = detail.selectedOptionIds[0];
        if (picked === "resume") {
          await handleResumeSquadFlow(pausedSquadRecord.key, "with_latest");
          return;
        }
        if (picked === "skip") {
          await handleResumeSquadFlow(pausedSquadRecord.key, "skip_current");
          return;
        }
        if (picked === "abandon" && pausedSquadRecord.groupRoomId) {
          await handleAbandonSquadFlow(pausedSquadRecord.groupRoomId);
          return;
        }
      }
      if (!formattedReply.trim()) return;
      // Do NOT add prompt.id to dismissedPromptIds here: handleSend synchronously sets
      // sending=true (hiding the tray immediately), and once sent the new user message
      // supersedes the prompt naturally. If sending fails/aborts or the user later rewinds
      // back to this message, the drawer cleanly reappears instead of being permanently suppressed.
      await handleSend(formattedReply, []);
    },
    [handleSend, pausedSquadRecord, handleResumeSquadFlow, handleAbandonSquadFlow],
  );

  const handleDismissInteractivePrompt = useCallback(() => {
    if (!activeInteractivePrompt) return;
    const promptId = activeInteractivePrompt.id;
    setDismissedPromptIds((prev) => {
      if (prev[promptId]) return prev;
      const next = { ...prev, [promptId]: true };
      saveDismissedPromptIds(next);
      return next;
    });
  }, [activeInteractivePrompt]);

  // Project running/waiting_approval child sub-room statuses onto their parent group
  // so Sidebar & Attention Tray ALWAYS reflect active background agents immediately after reload!
  const projectedLiveRoomTurnStatuses = useMemo(() => {
    const merged: Record<string, LiveRoomTurnStatus> = { ...liveRoomTurnStatuses };
    for (const room of rooms) {
      if (room.kind === "direct" && room.parentGroupId) {
        const childState =
          liveRoomTurnStatuses[room.id] ||
          (backgroundRunningRoomIds.includes(room.id) ? "typing" : undefined);
        if (childState) {
          if (childState === "waiting_approval" || !merged[room.parentGroupId]) {
            merged[room.parentGroupId] = childState;
          }
        }
      }
    }
    for (const [squadGroupId, flow] of Object.entries(liveSquadFlowsByGroup)) {
      const subState = flow.activeBackendRoomId
        ? liveRoomTurnStatuses[flow.activeBackendRoomId]
        : undefined;
      merged[squadGroupId] = subState === "waiting_approval" ? "waiting_approval" : "typing";
    }
    // Multi-run workflow status aggregation onto project mother room (highest priority wins)
    for (const run of workflowRuns) {
      const pid = run.projectRoomId;
      if (!pid) continue;
      const needsHuman =
        (run.status === "waiting_gate" && Boolean(run.activeGate?.humanOnly)) ||
        run.status === "awaiting_final_review";
      if (needsHuman) {
        merged[pid] = "waiting_approval";
      } else if (
        (run.status === "running" || run.status === "waiting_gate") &&
        merged[pid] !== "waiting_approval"
      ) {
        merged[pid] = "typing";
      }
    }
    return merged;
  }, [liveRoomTurnStatuses, backgroundRunningRoomIds, rooms, liveSquadFlowsByGroup, workflowRuns]);

  const typingRoomIds = useMemo(() => {
    const ids = new Set<string>(backgroundRunningRoomIds);
    for (const [rid, state] of Object.entries(projectedLiveRoomTurnStatuses)) {
      if (state === "typing") ids.add(rid);
    }
    for (const squadGroupId of Object.keys(liveSquadFlowsByGroup)) {
      ids.add(squadGroupId);
    }
    if (sending || reviewRunning) {
      const current = activeTurnRoomIdRef.current || activeRoomId;
      if (current) ids.add(current);
    }
    return Array.from(ids);
  }, [
    backgroundRunningRoomIds,
    projectedLiveRoomTurnStatuses,
    liveSquadFlowsByGroup,
    sending,
    reviewRunning,
    activeRoomId,
  ]);

  const projectedLiveTurnStartedAt = useMemo(() => {
    const merged: Record<string, number> = { ...liveRoomStartedAt };
    for (const room of rooms) {
      if (room.kind === "direct" && room.parentGroupId) {
        const childTs = liveRoomStartedAt[room.id];
        if (typeof childTs === "number" && childTs > (merged[room.parentGroupId] ?? 0)) {
          merged[room.parentGroupId] = childTs;
        }
      }
    }
    for (const [squadGroupId, flow] of Object.entries(liveSquadFlowsByGroup)) {
      const childTs = flow.activeBackendRoomId ? liveRoomStartedAt[flow.activeBackendRoomId] ?? 0 : 0;
      const bestTs = Math.max(merged[squadGroupId] ?? 0, flow.startedAt || 0, childTs);
      if (bestTs > 0) {
        merged[squadGroupId] = bestTs;
      }
    }
    return merged;
  }, [liveRoomStartedAt, rooms, liveSquadFlowsByGroup]);

  const waitingScheduleByRoom = useMemo(
    () => (uiPlugins.scheduler ? computeWaitingScheduleByRoom(scheduledTasks, rooms) : {}),
    [uiPlugins.scheduler, scheduledTasks, rooms],
  );

  const effectiveTrafficLight = liveTrafficLight ?? health?.trafficLight ?? null;

  const roomResourceActivityByRoom = useMemo(
    () => computeRoomResourceActivityByRoom(waitingScheduleByRoom, effectiveTrafficLight, rooms),
    [waitingScheduleByRoom, effectiveTrafficLight, rooms],
  );

  const waitingScheduleRoomIds = useMemo(
    () =>
      Object.entries(roomResourceActivityByRoom)
        .filter(([, a]) => a.kind === "waiting_schedule")
        .map(([id]) => id),
    [roomResourceActivityByRoom],
  );

  const resourceQueuedRoomIds = useMemo(
    () =>
      Object.entries(roomResourceActivityByRoom)
        .filter(([, a]) => a.kind === "resource_queued")
        .map(([id]) => id),
    [roomResourceActivityByRoom],
  );

  const backgroundJobRoomIds = useMemo(
    () =>
      Object.entries(roomResourceActivityByRoom)
        .filter(([, a]) => a.kind === "background_running")
        .map(([id]) => id),
    [roomResourceActivityByRoom],
  );

  const roomStatusMap = useMemo(
    () =>
      buildRoomActivityStatusMap(
        projectedLiveRoomTurnStatuses,
        unreadRoomStatuses,
        typingRoomIds,
        waitingScheduleRoomIds,
        resourceQueuedRoomIds,
        backgroundJobRoomIds,
      ),
    [
      projectedLiveRoomTurnStatuses,
      unreadRoomStatuses,
      typingRoomIds,
      waitingScheduleRoomIds,
      resourceQueuedRoomIds,
      backgroundJobRoomIds,
    ],
  );

  const attentionRooms = useMemo(() => {
    const activeParentIds = new Set(rooms.filter((r) => !r.archived).map((r) => r.id));
    return rooms
      .filter((room) => {
        if (room.archived) return false;
        if (isWorkflowSubRoom(room)) return false;
        const isHiddenSubRoom = isHiddenChildSubRoom(room, activeParentIds);
        const st = roomStatusMap[room.id];
        if (isHiddenSubRoom) {
          return st === "waiting_approval";
        }
        return st === "awaiting_reply" || st === "waiting_approval" || st === "error";
      })
      .sort((a, b) => {
        const aPin = a.pinned ? 1 : 0;
        const bPin = b.pinned ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        const aTs = Math.max(
          Date.parse(a.updatedAt || "") || 0,
          projectedLiveTurnStartedAt[a.id] ?? 0,
          a.pinned ? Date.parse(a.pinnedAt || "") || 0 : 0,
        );
        const bTs = Math.max(
          Date.parse(b.updatedAt || "") || 0,
          projectedLiveTurnStartedAt[b.id] ?? 0,
          b.pinned ? Date.parse(b.pinnedAt || "") || 0 : 0,
        );
        if (bTs !== aTs) return bTs - aTs;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
  }, [rooms, roomStatusMap, projectedLiveTurnStartedAt]);

  const attentionCount = attentionRooms.length;

  // Stable callbacks so React.memo on ActivityRail / Sidebar / ContactsSidebar / RightPaneHost skips
  // redundant re-renders during 60Hz AI streaming updates.
  const latestUiActionsRef = useRef({
    isPreviewOpen,
    activeRail,
    attentionRooms,
    activeRoomId,
    selectedRoomId: selectedRoom?.id,
    handleCollapseRightPane,
    handleSelectRoom,
    handleStartDraft,
    handleJumpToSearchMessage,
    handleOpenChatInfo,
    handleOpenSquadBoard,
    handleOpenWorkflowBoard,
    handleOpenScheduler,
    handleOpenIosSimulator,
    handleToggleSchedulerFromRail,
    openSettingsWindow,
    applyExternalRoomUpdated,
    applyExternalRoomDeleted,
  });
  latestUiActionsRef.current = {
    isPreviewOpen,
    activeRail,
    attentionRooms,
    activeRoomId,
    selectedRoomId: selectedRoom?.id,
    handleCollapseRightPane,
    handleSelectRoom,
    handleStartDraft,
    handleJumpToSearchMessage,
    handleOpenChatInfo,
    handleOpenSquadBoard,
    handleOpenWorkflowBoard,
    handleOpenScheduler,
    handleOpenIosSimulator,
    handleToggleSchedulerFromRail,
    openSettingsWindow,
    applyExternalRoomUpdated,
    applyExternalRoomDeleted,
  };

  const handleSelectRailStable = useCallback((nextRail: RailSectionId) => {
    const cur = latestUiActionsRef.current;
    if (cur.isPreviewOpen) {
      cur.handleCollapseRightPane();
      setActiveRail(nextRail);
      return;
    }
    if (nextRail === "chats" && cur.activeRail === "chats" && cur.attentionRooms.length > 0) {
      const nextUnread =
        cur.attentionRooms.find((r) => r.id !== cur.activeRoomId) || cur.attentionRooms[0];
      if (nextUnread) {
        cur.handleSelectRoom(nextUnread.id);
      }
    }
    setActiveRail(nextRail);
  }, []);

  const handleOpenGeneralSettingsStable = useCallback(() => {
    latestUiActionsRef.current.openSettingsWindow("general");
  }, []);

  const handleDevReloadStable = useCallback(() => {
    if (devReloading) return;
    setDevReloading(true);
    void triggerDevReload()
      .then((res) => {
        if (!res.ok && res.error) {
          toast.warning(res.error);
        }
      })
      .catch((err) => {
        toast.error((err as Error).message);
      })
      .finally(() => {
        setDevReloading(false);
      });
  }, [devReloading]);

  const handleStartDraftStable = useCallback(() => {
    latestUiActionsRef.current.handleStartDraft();
  }, []);

  const handleSelectRoomStable = useCallback((roomId: string) => {
    latestUiActionsRef.current.handleSelectRoom(roomId);
  }, []);

  const handleSelectMessageHitStable = useCallback(
    (roomId: string, segmentId: string, messageId: string) => {
      void latestUiActionsRef.current.handleJumpToSearchMessage(roomId, segmentId, messageId);
    },
    [],
  );

  const handleRequestDeleteRoomStable = useCallback((r: VirtualRoom) => {
    setConfirmDeleteRoom(r);
  }, []);

  const handleRequestBatchDeleteRoomsStable = useCallback(
    (targets: VirtualRoom[], onDone?: () => void) => {
      if (targets.length === 0) return;
      setConfirmBatchDeleteRooms({ rooms: targets, onDone });
    },
    [],
  );

  const handleRequestBatchCreateGroupStable = useCallback(
    (targetRooms: VirtualRoom[], targetPersonas: Persona[], onDone?: () => void) => {
      if (targetPersonas.length === 0) return;
      setBatchGroupNameDraft("");
      setConfirmBatchCreateGroup({ rooms: targetRooms, personas: targetPersonas, onDone });
    },
    [],
  );

  const handleRequestBatchCleanContactsStable = useCallback(
    (payload: { rooms: VirtualRoom[]; personas: Persona[] }, onDone?: () => void) => {
      if (payload.rooms.length === 0 && payload.personas.length === 0) return;
      setConfirmBatchCleanContacts({ ...payload, onDone });
    },
    [],
  );

  const handleSelectContactStable = useCallback((ref: SelectedContactRef) => {
    setSelectedContact(ref);
  }, []);

  const handleSelectContactFromMobile = useCallback(
    (ref: SelectedContactRef) => {
      setSelectedContact(ref);
      setActiveRail("contacts");
      setMobileSidebarOpen(false);
      if (viewportWidth < 680 && isPreviewOpen) {
        handleCollapseRightPane();
      }
    },
    [viewportWidth, isPreviewOpen, handleCollapseRightPane],
  );

  const handleSelectRightTabStable = useCallback((tabId: string) => {
    setActiveRightTabId(tabId);
    setRightPaneRevealSeq((n) => n + 1);
  }, []);

  const handleToggleSchedulerFromRailStable = useCallback(() => {
    latestUiActionsRef.current.handleToggleSchedulerFromRail();
  }, []);

  const handleOpenRightPluginTabStable = useCallback((pluginId: string) => {
    const cur = latestUiActionsRef.current;
    if (pluginId === CHAT_INFO_PLUGIN_ID) {
      cur.handleOpenChatInfo();
    } else if (pluginId === SQUAD_BOARD_PLUGIN_ID) {
      cur.handleOpenSquadBoard(cur.selectedRoomId);
    } else if (pluginId === WORKFLOW_BOARD_PLUGIN_ID) {
      cur.handleOpenWorkflowBoard(cur.selectedRoomId);
    } else if (pluginId === SCHEDULER_PLUGIN_ID) {
      cur.handleOpenScheduler();
    } else if (pluginId === IOS_SIMULATOR_PLUGIN_ID) {
      cur.handleOpenIosSimulator();
    }
  }, []);

  const handleToggleRightExpandStable = useCallback(() => {
    setRightDrawerExpanded((prev) => !prev);
  }, []);

  // Pure-GPU 3-Layer Coordinate Geometry (ALL layers anchored `left: 0`, moved strictly via `translate3d`):
  const desktopLeftW = hasDesktopLeft ? effectiveLeftWidth : 0;
  const centerWidthForLeft = Math.max(240, effectiveCardWidth - desktopLeftW);
  const centerWidthForRight =
    viewportWidth < 680
      ? effectiveCardWidth
      : Math.max(240, effectiveCardWidth - effectiveRightWidth);

  const isVisualLeftOpen = hasDesktopLeft && visualPaneMode === "left";
  const isVisualRightOpen = visualPaneMode === "right" || visualPaneMode === "expanded";
  const isVisualRightExpanded = visualPaneMode === "expanded";
  const shouldAnimatePanes = isPaneAnimating && !resizingPanel;
  const paneAnimClass = shouldAnimatePanes ? "tedcub-pane-layer--animating" : "";

  // Layer 1: Left Sidebar (`width = L`, GPU translate 0 <-> -L)
  const leftLayerX = isVisualLeftOpen ? 0 : -effectiveLeftWidth;
  const isLeftIdleHidden = !isVisualLeftOpen && !isPaneAnimating;
  const leftSlotStyle: React.CSSProperties = {
    width: `${effectiveLeftWidth}px`,
    transform: `translate3d(${leftLayerX}px, 0, 0)`,
    zIndex: 12,
  };

  // Layer 2: Center Stage (NEVER changes width during GPU slide; moves strictly via translate3d!)
  // Uses CSS container width (`100cqw`) so window resize/zoom updates Frame 0 with zero React state lag.
  const centerSlotWidth =
    centerWidthMode === "left" ? centerWidthForLeft : centerWidthForRight;
  const centerSlotWidthCss =
    centerWidthMode === "left"
      ? hasDesktopLeft
        ? `calc(100cqw - ${desktopLeftW}px)`
        : "100cqw"
      : viewportWidth < 680
        ? "100cqw"
        : `calc(100cqw - ${effectiveRightWidth}px)`;
  const centerLayerXCss =
    visualPaneMode === "left"
      ? `${desktopLeftW}px`
      : visualPaneMode === "expanded"
        ? viewportWidth < 680
          ? "-100cqw"
          : `calc(${effectiveRightWidth}px - 100cqw)`
        : "0px";
  const isCenterIdleHidden = isVisualRightExpanded && !isPaneAnimating;
  const centerSlotStyle: React.CSSProperties = {
    width: centerSlotWidthCss,
    transform: `translate3d(${centerLayerXCss}, 0, 0)`,
    opacity: isVisualRightExpanded ? 0.35 : 1,
    zIndex: 5,
  };

  // Layer 3: Right Pane (GPU translate W <-> C_right <-> 0; Fullscreen pins top-right buttons via inverse transform!)
  const rightLayerWidthCss = rightFullWidth ? "100cqw" : `${effectiveRightWidth}px`;
  const rightLayerXCss =
    visualPaneMode === "left"
      ? "100cqw"
      : visualPaneMode === "expanded"
        ? "0px"
        : viewportWidth < 680
          ? "0px"
          : `calc(100cqw - ${effectiveRightWidth}px)`;
  const rightHeaderOffset =
    rightFullWidth && visualPaneMode === "right"
      ? viewportWidth < 680
        ? "0px"
        : `calc(${effectiveRightWidth}px - 100cqw)`
      : 0;
  const isRightIdleHidden = !isVisualRightOpen && !isPaneAnimating;
  const rightSlotStyle: React.CSSProperties = {
    width: rightLayerWidthCss,
    transform: `translate3d(${rightLayerXCss}, 0, 0)`,
    zIndex: 16,
  };

  if (!lanReady) {
    if (!lanGate.checked && !lanGate.pairing) {
      return <div className="h-full w-full bg-slate-50" />;
    }
    return (
      <LanAuthGate
        enabled={lanGate.enabled}
        pairing={lanGate.pairing}
        errorMessage={lanGate.errorMessage}
        onSubmitPasscode={handleSubmitLanPasscode}
        onRetryStatus={checkLanGate}
      />
    );
  }

  const mobileAlertTone: "attention" | "typing" | null =
    attentionCount > 0 ? "attention" : typingRoomIds.length > 0 ? "typing" : null;
  const mobileDrawerWidth = Math.max(260, Math.min(328, Math.round(viewportWidth * 0.85)));
  const hasAppUpdateForBadge =
    appUpdateState?.status === "available" ||
    appUpdateState?.status === "downloading" ||
    appUpdateState?.status === "verifying" ||
    appUpdateState?.status === "installing";

  return (
    <>
      {/* Transparent full-viewport capture layer while resizing so iframes never steal pointer events */}
      {resizingPanel && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-50 cursor-col-resize select-none"
        />
      )}

      <div className="tedcub-frosted-base relative flex h-full w-full max-w-full overflow-clip text-slate-900">
        {/* WeChat-aligned Leftmost Vertical Activity Rail (76px, directly on native Apple frosted baseplate) */}
        <div className="hidden h-full shrink-0 md:flex">
          <ActivityRail
            activeRail={activeRail}
            typingCount={typingRoomIds.length}
            attentionCount={attentionCount}
            schedulerEnabled={uiPlugins.scheduler}
            schedulerActive={isPreviewOpen && isSchedulerOpen}
            scheduleIndicator={scheduleIndicator}
            workflowIndicator={workflowRailIndicator}
            health={health}
            appUpdateState={appUpdateState}
            devReloading={devReloading}
            onSelectRail={handleSelectRailStable}
            onOpenScheduler={handleToggleSchedulerFromRailStable}
            onDevReload={handleDevReloadStable}
            onOpenSettings={handleOpenGeneralSettingsStable}
          />
        </div>

        {/* Mobile Responsive WeChat-Style Navigation Drawer */}
        <MobileNavDrawer
          open={mobileSidebarOpen}
          widthPx={mobileDrawerWidth}
          activeRail={activeRail}
          attentionCount={attentionCount}
          typingCount={typingRoomIds.length}
          schedulerEnabled={uiPlugins.scheduler}
          schedulerActive={isPreviewOpen && isSchedulerOpen}
          scheduleIndicator={scheduleIndicator}
          workflowIndicator={workflowRailIndicator}
          hasAppUpdate={hasAppUpdateForBadge}
          health={health}
          onClose={() => setMobileSidebarOpen(false)}
          onSelectRail={(rail) => handleSelectRailStable(rail)}
          onOpenScheduler={() => {
            setMobileSidebarOpen(false);
            handleToggleSchedulerFromRailStable();
          }}
          onOpenSettings={() => {
            setMobileSidebarOpen(false);
            openSettingsWindow("general");
          }}
        >
          {activeRail === "contacts" ? (
            <ContactsSidebar
              personas={personas}
              rooms={rooms}
              selectedContact={selectedContact}
              width={mobileDrawerWidth}
              hideRightBorder
              onSelectContact={handleSelectContactFromMobile}
              onCreatePersona={handleCreateContactPersona}
              onRequestBatchCleanContacts={handleRequestBatchCleanContactsStable}
            />
          ) : (
            <Sidebar
              rooms={rooms}
              activeRoomId={activeRoomId}
              typingRoomIds={typingRoomIds}
              roomStatusMap={roomStatusMap}
              waitingScheduleByRoom={waitingScheduleByRoom}
              roomResourceActivityByRoom={roomResourceActivityByRoom}
              activeTurnStartedAtByRoom={projectedLiveTurnStartedAt}
              draftMode={draftMode}
              health={health}
              hasAppUpdate={hasAppUpdateForBadge}
              width={mobileDrawerWidth}
              hideRightBorder
              showBrandAndSettings={false}
              roomsLoading={booting || roomsLoadStatus === "loading"}
              slowLoading={slowBoot}
              roomsLoadError={roomsLoadError}
              retryingRooms={retryingRooms}
              onRetryLoadRooms={handleRetryLoadRooms}
              onStartDraft={() => handleStartDraft()}
              onSelectRoom={handleSelectRoom}
              onSelectMessageHit={(roomId, segmentId, messageId) =>
                void handleJumpToSearchMessage(roomId, segmentId, messageId)
              }
              onTogglePin={handleTogglePin}
              onRequestDeleteRoom={(r) => setConfirmDeleteRoom(r)}
              onRequestBatchDeleteRooms={handleRequestBatchDeleteRoomsStable}
              onRequestBatchCreateGroup={handleRequestBatchCreateGroupStable}
              onOpenSettings={() => {
                setMobileSidebarOpen(false);
                openSettingsWindow("general");
              }}
            />
          )}
        </MobileNavDrawer>

        {/* Outer Frosted Bezel Frame holding ONE Unified Floating Rounded White Card (Pure-GPU 3-Layer Sliding Blocks) */}
        <main className="tedcub-safe-top flex h-full min-w-0 flex-1 p-0 md:py-2 md:pr-2 md:pl-0">
          <div
            ref={unifiedCardRef}
            className="tedcub-unified-card relative h-full min-w-0 flex-1 overflow-clip"
          >
            {activeRail === "workflows" && (
              <div className="absolute inset-0 z-30 flex flex-col overflow-hidden bg-white">
                <WorkflowOverviewStage
                  workflowRuns={workflowRuns}
                  liveStageByKey={workflowLiveStageByKey}
                  rooms={rooms}
                  onRefreshRuns={refreshWorkflowRunsStrict}
                  onRoomsUpdated={(nextRooms) => reconcileFreshRoomList(nextRooms)}
                  onNotice={(msg) => toast.success(msg)}
                  onOpenProjectRoom={(projectRoomId) => handleSelectRoom(projectRoomId)}
                  onOpenStageSubRoom={(subRoomId) => handleSelectRoom(subRoomId)}
                  onToggleMobileSidebar={() => setMobileSidebarOpen(true)}
                />
              </div>
            )}
            {activeRail === "token-opt" && (
              <div className="absolute inset-0 z-30 flex flex-col overflow-hidden bg-white">
                <TokenOptimizationStage
                  health={health}
                  onToggleMobileSidebar={() => setMobileSidebarOpen(true)}
                  onConfigUpdated={async () => {
                    await refreshAll();
                  }}
                  onOpenModelSettings={() => openSettingsWindow("model")}
                  onStartCalibration={handleStartTokenCalibration}
                />
              </div>
            )}
            {activeRail === "quotas" && (
              <div className="absolute inset-0 z-30 flex flex-col overflow-hidden bg-white">
                <QuotaMonitorStage onToggleMobileSidebar={() => setMobileSidebarOpen(true)} />
              </div>
            )}
            {/* Layer 1: Left Column (pure GPU translate3d, 0 internal reflow) */}
            {hasDesktopLeft && (
              <div
                style={leftSlotStyle}
                aria-hidden={!isVisualLeftOpen}
                className={`tedcub-pane-layer tedcub-pane-layer--isolated hidden md:block ${paneAnimClass} ${
                  isLeftIdleHidden
                    ? "tedcub-pane-layer--idle-hidden"
                    : !isVisualLeftOpen
                      ? "tedcub-pane-layer--offscreen"
                      : ""
                }`}
              >
                <div className="h-full w-full overflow-hidden">
                  <div className={activeRail === "contacts" ? "h-full" : "hidden"}>
                    <ContactsSidebar
                      personas={personas}
                      rooms={rooms}
                      selectedContact={selectedContact}
                      width={effectiveLeftWidth}
                      hideRightBorder
                      onSelectContact={handleSelectContactStable}
                      onCreatePersona={handleCreateContactPersona}
                      onRequestBatchCleanContacts={handleRequestBatchCleanContactsStable}
                    />
                  </div>
                  <div className={activeRail === "chats" ? "h-full" : "hidden"}>
                    <Sidebar
                      rooms={rooms}
                      activeRoomId={activeRoomId}
                      typingRoomIds={typingRoomIds}
                      roomStatusMap={roomStatusMap}
                      waitingScheduleByRoom={waitingScheduleByRoom}
                      roomResourceActivityByRoom={roomResourceActivityByRoom}
                      activeTurnStartedAtByRoom={projectedLiveTurnStartedAt}
                      draftMode={draftMode}
                      health={health}
                      width={effectiveLeftWidth}
                      hideRightBorder
                      roomsLoading={booting || roomsLoadStatus === "loading"}
                      slowLoading={slowBoot}
                      roomsLoadError={roomsLoadError}
                      retryingRooms={retryingRooms}
                      onRetryLoadRooms={handleRetryLoadRooms}
                      onStartDraft={handleStartDraftStable}
                      onSelectRoom={handleSelectRoomStable}
                      onSelectMessageHit={handleSelectMessageHitStable}
                      onTogglePin={handleTogglePin}
                      onRequestDeleteRoom={handleRequestDeleteRoomStable}
                      onRequestBatchDeleteRooms={handleRequestBatchDeleteRoomsStable}
                      onRequestBatchCreateGroup={handleRequestBatchCreateGroupStable}
                      onOpenSettings={handleOpenGeneralSettingsStable}
                    />
                  </div>
                </div>
                <ResizableDivider
                  direction="left"
                  edge="right"
                  hidden={!isVisualLeftOpen && !shouldAnimatePanes}
                  onResizeStart={handleLeftDividerResizeStart}
                  onResize={handleLeftDividerResize}
                  onResizeEnd={handleDividerResizeEnd}
                  onDoubleClick={() => setLeftSidebarWidth(clampLeftWidth(LAYOUT_LIMITS.LEFT_DEFAULT))}
                  ariaLabel="拖动调整左侧栏宽度，双击恢复默认"
                />
              </div>
            )}

            {/* Layer 2: Center Column (pure GPU translate3d, 0 mid-animation reflow) */}
            <div
              style={centerSlotStyle}
              aria-hidden={isVisualRightExpanded}
              className={`tedcub-pane-layer tedcub-pane-layer--center flex min-w-0 flex-col overflow-clip bg-white ${paneAnimClass} ${
                isCenterIdleHidden
                  ? "tedcub-pane-layer--idle-hidden"
                  : isVisualRightExpanded
                    ? "tedcub-pane-layer--offscreen"
                    : ""
              }`}
            >
              {activeRail === "contacts" && (
                <ContactDetailStage
                  selectedContact={selectedContact}
                  personas={personas}
                  rooms={rooms}
                  onSelectContact={(ref) => setSelectedContact(ref)}
                  onMessagePersona={handleOpenPersonaDirectMessage}
                  onOpenRoom={handleOpenContactRoom}
                  onUnfollowPersona={handleUnfollowPersona}
                  onTogglePersonaContacts={handleTogglePersonaContacts}
                  onDeleteGroupRoom={(r) => setConfirmDeleteRoom(r)}
                  onSavePersonaProfile={handleSavePersonaProfile}
                  leftSidebarCollapsed={hasDesktopLeft && isPreviewOpen}
                  onExpandLeftSidebar={handleCollapseRightPane}
                  onToggleMobileSidebar={() => setMobileSidebarOpen(true)}
                  rightPaneOpen={isPreviewOpen}
                  onToggleRightPane={canToggleRightPane ? handleToggleArtifactDrawer : undefined}
                />
              )}
              <div
                className={
                  activeRail === "chats"
                    ? "flex h-full min-w-0 flex-1 flex-col overflow-hidden"
                    : "hidden"
                }
              >
                {!draftMode && !selectedRoom && (booting || roomsLoadStatus === "loading") ? (
                  <div className="relative flex h-full flex-1 flex-col items-center justify-center bg-white px-6 text-center">
                    <button
                      type="button"
                      onClick={() => setMobileSidebarOpen(true)}
                      aria-label={t("chat.openMobileSidebar")}
                      className="absolute top-3 left-3 inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition hover:bg-slate-100 md:hidden"
                    >
                      <Menu className="h-5 w-5" aria-hidden="true" />
                    </button>
                    <div
                      role="status"
                      aria-live="polite"
                      className="flex max-w-sm flex-col items-center gap-3"
                    >
                      <Loader2 className="h-6 w-6 animate-spin text-slate-400" aria-hidden="true" />
                      <div className="text-sm font-medium text-slate-700">
                        {t("boot.connectingTitle")}
                      </div>
                      {slowBoot && (
                        <p className="text-xs leading-relaxed text-amber-600">
                          {t("boot.slowNetworkHint")}
                        </p>
                      )}
                    </div>
                  </div>
                ) : !draftMode && !selectedRoom && roomsLoadStatus === "error" ? (
                  <div className="relative flex h-full flex-1 flex-col items-center justify-center bg-white px-6 text-center">
                    <button
                      type="button"
                      onClick={() => setMobileSidebarOpen(true)}
                      aria-label={t("chat.openMobileSidebar")}
                      className="absolute top-3 left-3 inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition hover:bg-slate-100 md:hidden"
                    >
                      <Menu className="h-5 w-5" aria-hidden="true" />
                    </button>
                    <div
                      role="alert"
                      className="flex w-full max-w-md flex-col items-center gap-3 rounded-2xl border border-rose-200/80 bg-rose-50/50 px-6 py-7"
                    >
                      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-rose-100 text-rose-600">
                        <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                      </div>
                      <div className="text-sm font-semibold text-slate-900">
                        {t("boot.loadFailedTitle")}
                      </div>
                      <p className="text-xs leading-relaxed text-slate-600">
                        {t("boot.loadFailedHint")}
                      </p>
                      <button
                        type="button"
                        disabled={retryingRooms}
                        onClick={handleRetryLoadRooms}
                        className="mt-1 inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-medium text-white transition hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${retryingRooms ? "animate-spin" : ""}`}
                          aria-hidden="true"
                        />
                        <span>{retryingRooms ? t("boot.retrying") : t("boot.retry")}</span>
                      </button>
                    </div>
                  </div>
                ) : draftMode || !selectedRoom ? (
                  <DraftStage
                    inputText={inputText}
                    attachments={attachments}
                    sending={sending}
                    stopping={stopping}
                    hub={hub}
                    health={health}
                    rooms={rooms}
                    runningRoomIds={backgroundRunningRoomIds}
                    enableMentions={uiPlugins["persona-mention"]}
                    leftSidebarCollapsed={hasDesktopLeft && isPreviewOpen}
                    onExpandLeftSidebar={handleCollapseRightPane}
                    rightPaneOpen={isPreviewOpen}
                    onToggleRightPane={handleToggleArtifactDrawer}
                    onOpenArtifact={handleOpenArtifact}
                    onInputChange={handleInputChange}
                    onAttachmentsChange={handleAttachmentsChange}
                    onSend={(override) => void handleSend(override)}
                    onStop={handleStopGeneration}
                    onRequestStopByEsc={handleRequestStopWithConfirm}
                    onSelectModel={handleQuickSelectModel}
                    onOpenModelSettings={() => openSettingsWindow("model")}
                    onOpenQuotaMonitor={() => handleSelectRailStable("quotas")}
                    draftAuthPreset={draftAuthPreset}
                    onSelectAuthPreset={handleQuickSelectAuthPreset}
                    onOpenAuthSettings={() => openSettingsWindow("permissions")}
                    onToggleMobileSidebar={() => setMobileSidebarOpen(true)}
                    mobileAlertTone={mobileAlertTone}
                    notices={draftNotices}
                    onNotice={(msg) => appendSystemNotice(msg)}
                    onRefreshHealth={async () => {
                      await refreshAll();
                    }}
                  />
                ) : (
                  <ChatStage
                    room={selectedRoom}
                    runningRoomIds={backgroundRunningRoomIds}
                    layoutWidthPx={centerSlotWidth}
                    isVisible={activeRail === "chats"}
                    messages={viewingSegmentRoomId === selectedRoom.id ? messages : []}
                    messagesReady={viewingSegmentRoomId === selectedRoom.id}
                    oldestPrevSegId={
                      viewingSegmentRoomId === selectedRoom.id ? oldestPrevSegId : null
                    }
                    hasMoreOlder={
                      viewingSegmentRoomId === selectedRoom.id ? hasMoreOlderMessages : false
                    }
                    loadingOlder={loadingOlderMessages}
                    nextSegId={viewingSegmentRoomId === selectedRoom.id ? nextSegId : null}
                    viewingSegmentId={
                      viewingSegmentRoomId === selectedRoom.id ? viewingSegmentId : null
                    }
                    viewingSegmentTopic={
                      viewingSegmentRoomId === selectedRoom.id ? viewingSegmentTopic : undefined
                    }
                    hub={hub}
                    health={health}
                    inputText={inputText}
                    attachments={attachments}
                    sending={sending || Boolean(activeSquadLiveFlow)}
                    stopping={stopping}
                    streamingText={activeSquadLiveFlow ? activeSquadLiveFlow.liveText : streamingText}
                    streamingSteps={activeSquadLiveFlow ? activeSquadLiveFlow.steps : streamingSteps}
                    taskPlan={
                      activeSquadLiveFlow
                        ? activeSquadLiveFlow.plan && activeSquadLiveFlow.plan.length > 0
                          ? {
                              roomId: selectedRoom.id,
                              steps: activeSquadLiveFlow.plan,
                              phase: "running" as const,
                            }
                          : null
                        : liveTaskPlan &&
                            (!liveTaskPlan.roomId || liveTaskPlan.roomId === selectedRoom.id)
                          ? liveTaskPlan
                          : null
                    }
                    onDismissTaskPlan={() => setLiveTaskPlan(null)}
                    interactivePrompt={activeInteractivePrompt}
                    onSubmitInteractivePrompt={handleSubmitInteractivePrompt}
                    onDismissInteractivePrompt={handleDismissInteractivePrompt}
                    pendingApprovals={(() => {
                      const merged: PendingApprovalRequest[] = [];
                      const seen = new Set<string>();
                      const pushUnique = (list?: PendingApprovalRequest[]) => {
                        if (!list) return;
                        for (const item of list) {
                          if (!seen.has(item.requestId)) {
                            seen.add(item.requestId);
                            merged.push(item);
                          }
                        }
                      };
                      pushUnique(pendingApprovals);
                      pushUnique(
                        globalPendingApprovals.filter(
                          (item) => !item.roomId || item.roomId === selectedRoom.id,
                        ),
                      );
                      pushUnique(activeSquadLiveFlow?.pendingApprovals);
                      return merged;
                    })()}
                    streamingPersona={
                      activeSquadLiveFlow ? activeSquadLiveFlow.speaker : streamingPersona
                    }
                    streamingBadgeText={activeSquadLiveFlow ? activeSquadLiveFlow.badgeText : null}
                    streamingStartedAt={
                      activeSquadLiveFlow ? activeSquadLiveFlow.startedAt : streamingStartedAt
                    }
                    allPersonas={personas}
                    allRooms={rooms}
                    reviewRunning={reviewRunning}
                    liveReview={liveReview}
                    composerRef={composerRef}
                    artifactDrawerOpen={isPreviewOpen}
                    onToggleArtifactDrawer={handleToggleArtifactDrawer}
                    enableMentions={uiPlugins["persona-mention"]}
                    enableSquadPlugin={uiPlugins["squad-board"]}
                    squadBoardOpen={isSquadBoardOpen}
                    onOpenSquadBoard={uiPlugins["squad-board"] ? handleOpenSquadBoard : undefined}
                    onExecuteSquadPlan={uiPlugins["squad-board"] ? handleExecuteSquadPlan : undefined}
                    onOpenArtifact={handleOpenArtifact}
                    onSelectModel={handleQuickSelectModel}
                    onOpenModelSettings={() => openSettingsWindow("model")}
                    onForceRollover={handleForceRollover}
                    onOpenTokenOptimization={() => handleSelectRailStable("token-opt")}
                    onOpenQuotaMonitor={() => handleSelectRailStable("quotas")}
                    onSelectAuthPreset={handleQuickSelectAuthPreset}
                    onOpenAuthSettings={() => setShowRoomAuthModal(true)}
                    onTogglePreventSleep={handleTogglePreventSleep}
                    waitingSchedule={waitingScheduleByRoom[selectedRoom.id] ?? null}
                    roomResourceActivity={roomResourceActivityByRoom[selectedRoom.id] ?? null}
                    onOpenScheduler={uiPlugins.scheduler ? handleOpenScheduler : undefined}
                    onInputChange={handleInputChange}
                    onAttachmentsChange={handleAttachmentsChange}
                    onSend={() => void handleSend()}
                    onStop={handleStopGeneration}
                    onRequestStopByEsc={handleRequestStopWithConfirm}
                    onResolveApproval={handleResolveApproval}
                    onRewindToMessage={handleRequestRewindToMessage}
                    onContinueAborted={(msg) => void handleContinueAborted(msg)}
                    onLoadOlderSegment={handleLoadOlderSegment}
                    onLoadNextSegment={handleLoadNextSegment}
                    onBackToLatestSegment={handleBackToLatestSegment}
                    chatInfoOpen={isChatInfoOpen}
                    onOpenInfoSheet={handleToggleChatInfo}
                    onOpenRenameSheet={handleOpenChatInfoForRename}
                    onOpenPersonaProfile={(p) => setProfilePersona(p)}
                    highlightedMessageId={highlightedMessageId}
                    onOpenOriginRoom={handleOpenOriginRoom}
                    returnToGroup={observeReturnGroup}
                    onReturnToGroup={(groupId) => handleSelectRoom(groupId)}
                    onToggleMobileSidebar={() => setMobileSidebarOpen(true)}
                    mobileAlertTone={mobileAlertTone}
                    leftSidebarCollapsed={hasDesktopLeft && isPreviewOpen}
                    onExpandLeftSidebar={handleCollapseRightPane}
                    onAcknowledgeUnread={acknowledgeRoomUnread}
                    unreadEntrySignal={unreadEntrySignal}
                    messagesFreshVersion={roomFreshVersions[selectedRoom.id] ?? 0}
                    onConsumeUnreadEntry={consumeUnreadEntrySignal}
                    onNotice={(msg) => appendSystemNotice(msg, selectedRoom.id)}
                  />
                )}
              </div>
            </div>

            {/* Layer 3: Right Column (pure GPU translate3d + inverse-transform fullscreen expansion) */}
            {rightPaneMounted && (
              <div
                style={rightSlotStyle}
                aria-hidden={!isVisualRightOpen}
                className={`tedcub-pane-layer tedcub-pane-layer--isolated ${paneAnimClass} ${
                  isRightIdleHidden
                    ? "tedcub-pane-layer--idle-hidden"
                    : !isVisualRightOpen
                      ? "tedcub-pane-layer--offscreen"
                      : ""
                }`}
              >
                <ResizableDivider
                  direction="right"
                  edge="left"
                  hidden={(!isVisualRightOpen && !shouldAnimatePanes) || isVisualRightExpanded}
                  onResizeStart={handleRightDividerResizeStart}
                  onResize={handleRightDividerResize}
                  onResizeEnd={handleDividerResizeEnd}
                  onDoubleClick={() => setRightDrawerWidth(clampRightWidth(LAYOUT_LIMITS.RIGHT_DEFAULT))}
                  ariaLabel="拖动调整右侧栏目宽度，双击恢复默认"
                />
                <div className="h-full w-full overflow-hidden">
                  <RightPaneHost
                    tabs={rightPaneTabs}
                    activeTabId={activeRightTabId}
                    recentItems={rightPaneRecent}
                    roomSuggestions={roomArtifactSuggestions}
                    roomMediaItems={roomMediaItems}
                    quickPanels={rightPaneQuickPanels}
                    expanded={isRightExpanded}
                    hibernateHeavyContent={rightPaneBodyHibernated && !isPreviewOpen}
                    revealSeq={rightPaneRevealSeq}
                    headerRightOffset={rightHeaderOffset}
                    headerRightAnimate={shouldAnimatePanes && rightFullWidth}
                    onSelectTab={handleSelectRightTabStable}
                    onCloseTab={handleCloseRightTab}
                    onOpenArtifact={handleOpenArtifact}
                    onReplaceArtifactTab={handleReplaceArtifactTab}
                    onOpenPluginTab={handleOpenRightPluginTabStable}
                    renderPluginTab={(tab) => {
                      if (tab.pluginId === CHAT_INFO_PLUGIN_ID) {
                        return (
                          <ChatInfoSheet
                            room={selectedRoom}
                            allPersonas={personas}
                            allRooms={rooms}
                            roomStatusMap={roomStatusMap}
                            typingRoomIds={typingRoomIds}
                            activeTurnStartedAtByRoom={projectedLiveTurnStartedAt}
                            focusNameRequestSeq={chatInfoFocusNameSeq}
                            onClose={() => handleCloseRightTab(CHAT_INFO_TAB_ID)}
                            onOpenPersonaProfile={(p) => setProfilePersona(p)}
                            onAddPersonaToChat={handleAddPersonaToChat}
                            onBatchAddPersonasToChat={handleBatchAddPersonasToChat}
                            onCreateAndAddPersona={handleCreateAndAddPersona}
                            onRemoveGroupMember={handleRemoveGroupMember}
                            onUpdateGroupMeta={handleUpdateGroupMeta}
                            onTogglePin={handleTogglePin}
                            onTogglePersonaContacts={handleTogglePersonaContacts}
                            onRequestDeleteRoom={(r) => setConfirmDeleteRoom(r)}
                            onDissolveGroup={(g) => setConfirmDissolveGroup(g)}
                            onOpenSearch={() => setShowSearch(true)}
                            onOpenSummaryBaton={() => setShowSummaryBaton(true)}
                            onOpenScheduler={uiPlugins.scheduler ? handleOpenScheduler : undefined}
                            onOpenRoomAuth={() => setShowRoomAuthModal(true)}
                            onTriggerGroupReview={() => {
                              setInputText((prev) => {
                                const next = prev.startsWith("@所有人")
                                  ? prev
                                  : `@所有人 ${prev}`;
                                writeDraftText(
                                  activeDraftKey,
                                  next,
                                  draftTextMemoryRef.current,
                                );
                                return next;
                              });
                              requestAnimationFrame(() => composerRef.current?.focus());
                            }}
                          />
                        );
                      }
                      if (tab.pluginId === SQUAD_BOARD_PLUGIN_ID && uiPlugins["squad-board"]) {
                        return (
                          <SquadBoardTab
                            activeRoom={selectedRoom}
                            allRooms={rooms}
                            liveRoomTurnStatuses={liveRoomTurnStatuses}
                            liveSquadFlow={
                              activeSquadLiveFlow ||
                              (preferredSquadGroupId
                                ? liveSquadFlowsByGroup[preferredSquadGroupId] || null
                                : null)
                            }
                            preferredGroupRoomId={preferredSquadGroupId}
                            onJumpToDirectPersona={(p, opts) =>
                              void handleOpenPersonaDirectMessage(p, opts)
                            }
                            onOpenGroupRoom={(groupId) => handleSelectRoom(groupId)}
                          />
                        );
                      }
                      if (tab.pluginId === WORKFLOW_BOARD_PLUGIN_ID && uiPlugins["workflow-board"]) {
                        return (
                          <WorkflowBoardTab
                            activeRoom={selectedRoom}
                            allRooms={rooms}
                            workflowRuns={workflowRuns}
                            liveStageByKey={workflowLiveStageByKey}
                            onOpenStageSubRoom={(subRoomId) => handleSelectRoom(subRoomId)}
                            onRefreshRuns={refreshWorkflowRuns}
                            onRoomsUpdated={(nextRooms) => reconcileFreshRoomList(nextRooms)}
                            onNotice={(msg) => appendSystemNotice(msg, selectedRoom?.id)}
                          />
                        );
                      }
                      if (tab.pluginId === SCHEDULER_PLUGIN_ID && uiPlugins.scheduler) {
                        return (
                          <SchedulerTab
                            activeRoom={selectedRoom}
                            allRooms={rooms}
                            roomsLoading={booting || roomsLoadStatus === "loading"}
                            roomsLoadFailed={roomsLoadStatus === "error"}
                            refreshSignal={scheduleRefreshSeq}
                            preferredMode={schedulerPreferredMode}
                            preferredModeSeq={schedulerPreferredModeSeq}
                            focusTaskId={schedulerFocusTaskId}
                            focusTaskSeq={schedulerFocusTaskSeq}
                            onJumpToRoom={(roomId) => handleSelectRoom(roomId)}
                            onIndicatorChanged={setScheduleIndicator}
                            onTasksChanged={setScheduledTasks}
                          />
                        );
                      }
                      if (tab.pluginId === IOS_SIMULATOR_PLUGIN_ID) {
                        return (
                          <IosSimulatorTab
                            isVisible={
                              isPreviewOpen &&
                              activeRightTabId === IOS_SIMULATOR_TAB_ID &&
                              !rightPaneBodyHibernated
                            }
                            onStatusChange={handleIosSimulatorStatusChange}
                          />
                        );
                      }
                      return null;
                    }}
                    onRemoveRecent={handleRemoveRightRecent}
                    onToggleExpand={handleToggleRightExpandStable}
                    onToggleRightPane={handleToggleArtifactDrawer}
                  />
                </div>
              </div>
            )}
          </div>
        </main>
      </div>

      {/* WeChat-style Minimal Persona Profile Card */}
      <PersonaProfileModal
        open={Boolean(profilePersona)}
        persona={profilePersona}
        onOpenChange={(v) => {
          if (!v) setProfilePersona(null);
        }}
        onSendMessage={handleOpenPersonaDirectMessage}
        onSaveProfile={handleSavePersonaProfile}
        onToggleContacts={handleTogglePersonaContacts}
      />

      {/* Plain-text Summary / Baton Dialog */}
      <SummaryBatonDialog
        open={showSummaryBaton}
        room={selectedRoom}
        onOpenChange={setShowSummaryBaton}
        onStartNewChatWithBaton={(plainText) => {
          handleStartDraft(plainText);
        }}
      />

      <RoomAuthModal
        open={showRoomAuthModal}
        room={selectedRoom}
        allRooms={rooms}
        onOpenChange={setShowRoomAuthModal}
        onRoomUpdated={(updatedRoom) => {
          upsertFreshRoom(updatedRoom);
        }}
      />

      {/* Unified Two-Column Secondary Settings Window */}
      <SettingsWindow
        open={showSettingsWindow}
        activeTab={settingsTab}
        subTabs={settingsSubTabs}
        onTabChange={(next) => {
          setSettingsTab(next);
          handleLoadSettingsTabData(next);
        }}
        onSubTabChange={(key, value) => {
          setSettingsSubTabs((prev) => ({ ...prev, [key]: value }));
        }}
        onOpenChange={setShowSettingsWindow}
        health={health}
        room={selectedRoom}
        hub={hub}
        trails={trails}
        traces={traces}
        pluginStates={uiPlugins}
        onTogglePlugin={handleToggleUiPlugin}
        onIosSimulatorStatusChange={handleIosSimulatorStatusChange}
        onOpenIosSimulatorTab={handleOpenIosSimulator}
        onStartAiGuide={(prompt) => {
          setShowSettingsWindow(false);
          if (sending || reviewRunning) {
            detachForegroundTurnToBackground();
          }
          setActiveRail("chats");
          setDraftMode(true);
          setActiveRoomId("");
          setDraftNotices([]);
          setDraftTextForKey("draft", "");
          setPendingAiGuidePrompt(prompt);
        }}
        onSaveLlmAndContext={async (payload) => {
          const { context, ...llmPayload } = payload;
          const res = await api.updateLlmConfig(llmPayload);
          const ctxRes = context ? await api.updateContextConfig(context) : null;
          if (ctxRes?.hub) {
            setHub(ctxRes.hub);
          }
          setHealth((prev) =>
            prev
              ? {
                  ...prev,
                  llm: res.llm,
                  modules: res.modules ?? prev.modules,
                  providers: res.providers ?? prev.providers,
                  kernelConfig: ctxRes?.context ?? prev.kernelConfig,
                }
              : prev,
          );
        }}
        onAuthPolicyUpdated={() => {
          void refreshSopStatus();
        }}
        onRoomUpdated={upsertFreshRoom}
        onRestoredFromTrash={(updatedRooms, restoredRoom, updatedPersonas) => {
          if ((sending || reviewRunning) && restoredRoom.id !== activeRoomId) {
            detachForegroundTurnToBackground();
          }
          setRooms(updatedRooms);
          if (updatedPersonas) setPersonas(updatedPersonas);
          clearUnreadRoomStatus(restoredRoom.id);
          setDraftMode(false);
          setDraftNotices([]);
          setActiveRail("chats");
          setActiveRoomId(restoredRoom.id);
          loadComposerDraftForKey(restoredRoom.id);
          void loadRoomMessages(restoredRoom.id);
        }}
        activeChatCount={(() => {
          const activeParentIds = new Set(rooms.filter((r) => !r.archived).map((r) => r.id));
          return rooms.filter(
            (r) => !r.archived && !isWorkflowSubRoom(r) && !isHiddenChildSubRoom(r, activeParentIds),
          ).length;
        })()}
        onAllChatsCleared={(updatedRooms, updatedPersonas) => {
          if (sending || reviewRunning) {
            detachForegroundTurnToBackground();
          }
          roomMessagesCacheRef.current.clear();
          setRooms(updatedRooms);
          setPersonas(updatedPersonas);
          unreadRoomStatusesRef.current = {};
          saveUnreadRoomStatuses({});
          setUnreadRoomStatuses({});
          setMessages([]);
          for (const r of rooms) {
            clearComposerDraftForKey(r.id);
          }
          clearComposerDraftForKey(DRAFT_FALLBACK_KEY);
          handleStartDraft("", { skipDetach: true });
        }}
        onRefreshAll={async () => {
          await refreshAll();
        }}
        onForceRollover={handleForceRollover}
        onClearTraces={async () => {
          await api.clearTraces();
          setTraces([]);
        }}
        onTrailAdded={(nextTrails) => {
          setTrails(nextTrails);
        }}
        onSynced={() => {
          // SopInspectorDrawer renders quiet inline feedback directly inside SettingsWindow
        }}
        onLoadTabData={handleLoadSettingsTabData}
        appUpdateState={appUpdateState}
        onAppUpdateStateChange={setAppUpdateState}
      />

      {/* History Search & Segment Bookmarks Dialog (Accessed via `...` -> 查找聊天记录) */}
      <HistorySearchDialog
        open={showSearch}
        onOpenChange={setShowSearch}
        roomId={selectedRoom?.id || ""}
        roomLabel={selectedRoom?.name}
        onJumpToSegment={handleJumpToSegment}
      />

      {/* Promote to manager confirmation */}
      <Dialog.Root
        open={Boolean(confirmPromoteRoom)}
        onOpenChange={(v) => {
          if (!v) setConfirmPromoteRoom(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-50 bg-slate-900/32" />
          <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-50 w-[90vw] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
            <div className="mb-3 flex items-center gap-2.5">
              <span
                className="h-9 w-9 shrink-0 rounded-xl border-[3px]"
                style={{ borderColor: "#ef4444" }}
              />
              <Dialog.Title className="text-base font-semibold text-slate-900">
                {`升「${confirmPromoteRoom ? primaryPersonaOf(confirmPromoteRoom)?.name || confirmPromoteRoom.name : ""}」为主管？`}
              </Dialog.Title>
            </div>
            <Dialog.Description className="mb-5 text-xs leading-relaxed text-slate-600">
              {MANAGER_PROMOTE_HINT}
            </Dialog.Description>
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="button"
                onClick={() => {
                  const target = confirmPromoteRoom;
                  setConfirmPromoteRoom(null);
                  if (target) void applyManagerRank(target, true);
                }}
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700"
              >
                确认升职
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Chat Confirmation Dialog */}
      <Dialog.Root
        open={Boolean(confirmDeleteRoom)}
        onOpenChange={(v) => {
          if (!v && !deletingRoom) {
            setConfirmDeleteRoom(null);
            setDeleteRoomError(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-50 bg-slate-900/32" />
          <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-50 w-[90vw] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
            <div className="mb-3 flex items-center gap-2.5 text-slate-700">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100">
                <EyeOff className="h-5 w-5" />
              </span>
              <Dialog.Title className="text-base font-semibold text-slate-900">
                {language === "en"
                  ? `Hide chat with "${confirmDeleteRoom?.name}"?`
                  : `隐藏与「${confirmDeleteRoom?.name}」的聊天？`}
              </Dialog.Title>
            </div>
            <p className="mb-5 text-xs leading-relaxed text-slate-600">
              {confirmDeleteRoom?.kind === "group"
                ? language === "en"
                  ? "This group chat will be hidden from the sidebar and moved to Settings → Trash. You can restore it anytime; permanent deletion is only done inside Trash."
                  : "将从左侧列表隐藏并移入「设置 → 回收站」，随时可一键恢复；如需彻底销毁请在回收站中操作。"
                : language === "en"
                  ? "This chat will be hidden from the sidebar and moved to Settings → Trash (recoverable anytime). The partner stays in Contacts; permanent deletion is only done inside Trash."
                  : "将从左侧列表隐藏并移入「设置 → 回收站」，随时可一键恢复；该搭档仍保留在通讯录中，如需彻底销毁请在回收站中操作。"}
            </p>
            {deleteRoomError && (
              <p role="status" className="mb-4 text-[11.5px] leading-relaxed text-slate-500">
                {deleteRoomError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={deletingRoom}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                >
                  {language === "en" ? "Cancel" : "取消"}
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={deletingRoom}
                onClick={() => void handleConfirmDeleteRoom()}
                className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {language === "en" ? "Hide Chat" : "移入回收站"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Rewind / Restore Checkpoint Confirmation Dialog */}
      <Dialog.Root
        open={Boolean(confirmRewind)}
        onOpenChange={(v) => {
          if (!v && !rewinding) {
            setConfirmRewind(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-50 bg-slate-900/32" />
          <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-50 w-[92vw] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
            <div className="mb-3 flex items-center gap-2.5 text-slate-800">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700">
                <RotateCcw className="h-4 w-4" />
              </span>
              <Dialog.Title className="text-base font-semibold text-slate-900">
                {language === "en"
                  ? "Rewind from this message?"
                  : "确认撤回此消息及后续对话？"}
              </Dialog.Title>
            </div>
            <p className="mb-3 text-xs leading-relaxed text-slate-600">
              {confirmRewind?.msg.role === "user"
                ? language === "en"
                  ? "This message and all later replies will be withdrawn, its content will return to the input box for editing, and AI context will sync to this point."
                  : "该消息及之后的对话将被撤回，原内容会退回底部输入框方便修改重发，AI 上下文也会同步回退到此处。"
                : language === "en"
                  ? "This reply and all later messages will be withdrawn, and AI context will sync back before this reply."
                  : "此条回复及之后的对话将被撤回，AI 上下文也会同步回退到此节点之前。"}
            </p>
            {confirmRewind?.msg.content && (
              <div className="mb-3 max-h-20 overflow-hidden rounded-xl border border-slate-200/80 bg-slate-50 px-3 py-2 text-[11.5px] leading-relaxed text-slate-600">
                <span className="line-clamp-3 break-words">{confirmRewind.msg.content}</span>
              </div>
            )}

            {confirmRewind?.loadingPreview && (
              <div className="mb-3 rounded-xl border border-slate-200/70 bg-slate-50/70 px-3 py-2 text-[11.5px] text-slate-500">
                {language === "en" ? "Checking affected local files…" : "正在检查受影响的本地文件…"}
              </div>
            )}

            {!confirmRewind?.loadingPreview &&
              confirmRewind?.files &&
              confirmRewind.files.length > 0 && (() => {
                const files = confirmRewind.files || [];
                const reversibleFiles = files.filter((f) => f.reversible);
                const selectedMap = confirmRewind.selectedPaths || {};
                const allReversibleSelected =
                  reversibleFiles.length > 0 &&
                  reversibleFiles.every((f) => Boolean(selectedMap[f.path]));
                return (
                  <div className="mb-4 rounded-xl border border-slate-200/90 bg-slate-50/60 p-2.5">
                    <div className="mb-2 flex items-center justify-between px-0.5 text-[11.5px] font-medium text-slate-700">
                      <span>
                        {language === "en"
                          ? `Affected files (${files.length})`
                          : `涉及文件改动（${files.length} 个）`}
                      </span>
                      {reversibleFiles.length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            const nextVal = !allReversibleSelected;
                            const nextMap: Record<string, boolean> = { ...selectedMap };
                            for (const rf of reversibleFiles) {
                              nextMap[rf.path] = nextVal;
                            }
                            setConfirmRewind((cur) =>
                              cur ? { ...cur, selectedPaths: nextMap } : cur,
                            );
                          }}
                          className="text-[11px] font-normal text-blue-600 hover:text-blue-700"
                        >
                          {allReversibleSelected
                            ? language === "en"
                              ? "Unselect all"
                              : "全不选"
                            : language === "en"
                              ? "Select all reversible"
                              : "全选可还原"}
                        </button>
                      )}
                    </div>
                    <div className="max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
                      {files.map((f) => {
                        const checked = Boolean(selectedMap[f.path]);
                        const parts = f.path.split(/[\\/]/).filter(Boolean);
                        const fileName = parts[parts.length - 1] || f.path;
                        const parentHint =
                          parts.length > 1
                            ? `${parts.length > 3 ? "…/" : ""}${parts.slice(-3, -1).join("/")}`
                            : "";
                        const badgeText =
                          f.action === "created"
                            ? f.reversible
                              ? language === "en"
                                ? "Created · Trash"
                                : "新建 · 移入废纸篓"
                              : language === "en"
                                ? "Created · Missing"
                                : "新建 · 已不存在"
                            : f.action === "modified" && f.reversible
                              ? language === "en"
                                ? "Modified · Restore"
                                : "修改 · 可还原"
                              : language === "en"
                                ? "External · No backup"
                                : "外部/脚本 · 未留原件";
                        const badgeCls = f.reversible
                          ? f.action === "created"
                            ? "bg-rose-50 text-rose-700 ring-rose-200/80"
                            : "bg-blue-50 text-blue-700 ring-blue-200/80"
                          : "bg-slate-100 text-slate-600 ring-slate-200/80";

                        return (
                          <div
                            key={f.path}
                            className="flex items-start gap-2 rounded-lg border border-slate-200/80 bg-white px-2.5 py-2"
                          >
                            {f.reversible ? (
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const isChecked = e.target.checked;
                                  setConfirmRewind((cur) =>
                                    cur
                                      ? {
                                          ...cur,
                                          selectedPaths: {
                                            ...(cur.selectedPaths || {}),
                                            [f.path]: isChecked,
                                          },
                                        }
                                      : cur,
                                  );
                                }}
                                className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-slate-300 text-slate-900 focus:ring-slate-400"
                              />
                            ) : (
                              <span
                                className="mt-1 h-2 w-2 shrink-0 rounded-full bg-slate-300"
                                aria-hidden="true"
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className="truncate text-[12px] font-medium text-slate-800"
                                  title={f.path}
                                >
                                  {fileName}
                                </span>
                                <span
                                  className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10px] font-medium ring-1 ${badgeCls}`}
                                >
                                  {badgeText}
                                </span>
                              </div>
                              {parentHint && (
                                <div
                                  className="mt-0.5 truncate font-mono text-[10.5px] text-slate-400"
                                  title={f.path}
                                >
                                  {parentHint}
                                </div>
                              )}
                              {f.conflict && (
                                <div className="mt-1 flex items-center gap-1 text-[10.5px] text-amber-700">
                                  <AlertTriangle className="h-3 w-3 shrink-0" />
                                  <span>
                                    {language === "en"
                                      ? "Changed manually after AI edit (unchecked by default)"
                                      : "AI 改动后文件又被变动过（默认不勾选以防覆盖）"}
                                  </span>
                                </div>
                              )}
                            </div>
                            {f.existsNow && (
                              <button
                                type="button"
                                onClick={() => void handleRevealRewindFile(f.path)}
                                title={
                                  language === "en" ? "Reveal in Finder" : "在访达中显示以核对"
                                }
                                className="shrink-0 rounded-md p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
                              >
                                <FolderOpen className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={rewinding}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                >
                  {language === "en" ? "Cancel" : "取消"}
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={rewinding}
                onClick={() => void handleConfirmRewind()}
                className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {rewinding
                  ? language === "en"
                    ? "Rewinding…"
                    : "正在撤回…"
                  : language === "en"
                    ? "Confirm Rewind"
                    : "确认撤回"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Dissolve Group Confirmation Dialog */}
      <Dialog.Root
        open={Boolean(confirmDissolveGroup)}
        onOpenChange={(v) => {
          if (!v && !dissolvingGroup) {
            setConfirmDissolveGroup(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-50 bg-slate-900/32" />
          <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-50 w-[90vw] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
            <div className="mb-3 flex items-center gap-2.5 text-rose-600">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-50">
                <AlertTriangle className="h-5 w-5" />
              </span>
              <Dialog.Title className="text-base font-semibold text-slate-900">
                {language === "en"
                  ? `Dissolve group "${confirmDissolveGroup?.name}"?`
                  : `解散群聊「${confirmDissolveGroup?.name}」？`}
              </Dialog.Title>
            </div>
            <p className="mb-5 text-xs leading-relaxed text-slate-600">
              {language === "en"
                ? "The group chat and any active workflow in it will end. Saved contacts remain in your Contacts list, while temporary group roles will be cleaned up."
                : "解散后该群聊及其自动协作流程将终止；已加入通讯录的常驻搭档会继续保留，临时拉入的群成员会自动收起清理。"}
            </p>
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={dissolvingGroup}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                >
                  {language === "en" ? "Cancel" : "取消"}
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={dissolvingGroup}
                onClick={async () => {
                  if (!confirmDissolveGroup || dissolvingGroup) return;
                  const target = confirmDissolveGroup;
                  setDissolvingGroup(true);
                  try {
                    await handleDissolveGroup(target);
                    setConfirmDissolveGroup(null);
                  } finally {
                    setDissolvingGroup(false);
                  }
                }}
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {dissolvingGroup
                  ? language === "en"
                    ? "Dissolving…"
                    : "正在解散…"
                  : language === "en"
                    ? "Dissolve Group"
                    : "确认解散"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Batch Create Group Confirmation Dialog */}
      <Dialog.Root
        open={Boolean(confirmBatchCreateGroup)}
        onOpenChange={(v) => {
          if (!v && !batchCreatingGroup) {
            setConfirmBatchCreateGroup(null);
            setBatchGroupNameDraft("");
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-50 bg-slate-900/32" />
          <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-50 w-[90vw] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
            <form onSubmit={(e) => void handleConfirmBatchCreateGroup(e)}>
              <div className="mb-3 flex items-center gap-2.5 text-slate-800">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100">
                  <Users className="h-5 w-5" />
                </span>
                <Dialog.Title className="text-base font-semibold text-slate-900">
                  {language === "en"
                    ? `Create group with ${confirmBatchCreateGroup?.personas.length || 0} members?`
                    : `确认创建 ${confirmBatchCreateGroup?.personas.length || 0} 人群聊？`}
                </Dialog.Title>
              </div>
              <p className="mb-3 text-xs leading-relaxed text-slate-600">
                {language === "en"
                  ? "Selected partners will be grouped into a new chat room (zero broadcast in daily use, parallel review on demand)."
                  : "将把所选搭档拉入同一个新群聊（平时零广播原位续聊，关键节点可随时发起群会审）。"}
              </p>
              {confirmBatchCreateGroup && confirmBatchCreateGroup.personas.length > 0 && (
                <div className="mb-3 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-xl border border-slate-200/80 bg-slate-50 p-2.5">
                  {confirmBatchCreateGroup.personas.map((p) => (
                    <span
                      key={p.id}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-slate-200/80 bg-white px-2 py-1 text-[11.5px] font-medium text-slate-700"
                    >
                      <PersonaAvatar
                        avatar={p.avatar}
                        name={p.name}
                        unknown={p.profileInitialized === false}
                        className="h-4 w-4 rounded-sm"
                        emojiClassName="text-[11px]"
                      />
                      <span className="truncate">{p.name}</span>
                    </span>
                  ))}
                </div>
              )}
              <input
                type="text"
                value={batchGroupNameDraft}
                onChange={(e) => setBatchGroupNameDraft(e.target.value)}
                disabled={batchCreatingGroup}
                placeholder={
                  language === "en"
                    ? "Group name (optional, auto-generated if empty)"
                    : "群名称（可选，留空自动按成员名生成）"
                }
                className="mb-4 w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800 outline-none focus:border-slate-400 disabled:opacity-50"
              />
              <div className="flex justify-end gap-2">
                <Dialog.Close asChild>
                  <button
                    type="button"
                    disabled={batchCreatingGroup}
                    className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                  >
                    {language === "en" ? "Cancel" : "取消"}
                  </button>
                </Dialog.Close>
                <button
                  type="submit"
                  disabled={batchCreatingGroup}
                  className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  {batchCreatingGroup
                    ? language === "en"
                      ? "Creating…"
                      : "创建中…"
                    : language === "en"
                      ? "Confirm"
                      : "确认建群"}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Batch Delete Chats Confirmation Dialog */}
      <Dialog.Root
        open={Boolean(confirmBatchDeleteRooms)}
        onOpenChange={(v) => {
          if (!v && !batchDeletingRooms) {
            setConfirmBatchDeleteRooms(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-50 bg-slate-900/32" />
          <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-50 w-[90vw] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
            <div className="mb-3 flex items-center gap-2.5 text-slate-700">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100">
                <EyeOff className="h-5 w-5" />
              </span>
              <Dialog.Title className="text-base font-semibold text-slate-900">
                {language === "en"
                  ? `Hide ${confirmBatchDeleteRooms?.rooms.length || 0} selected chats?`
                  : `批量隐藏选中的 ${confirmBatchDeleteRooms?.rooms.length || 0} 个聊天？`}
              </Dialog.Title>
            </div>
            <p className="mb-3 text-xs leading-relaxed text-slate-600">
              {language === "en"
                ? "These chats will be hidden from your sidebar and moved to Settings → Trash, where they can be restored anytime. Permanent deletion is only done inside Trash."
                : "这些聊天将从左侧列表隐藏并移入「设置 → 回收站」，随时可一键恢复；如需彻底销毁请在回收站中操作。"}
            </p>
            {confirmBatchDeleteRooms && confirmBatchDeleteRooms.rooms.length > 0 && (
              <div className="mb-4 max-h-24 overflow-y-auto rounded-xl border border-slate-200/80 bg-slate-50 px-3 py-2 text-[11.5px] leading-relaxed text-slate-600">
                {confirmBatchDeleteRooms.rooms
                  .slice(0, 5)
                  .map((r) => r.name)
                  .join("、")}
                {confirmBatchDeleteRooms.rooms.length > 5
                  ? language === "en"
                    ? ` and ${confirmBatchDeleteRooms.rooms.length - 5} more`
                    : ` 等共 ${confirmBatchDeleteRooms.rooms.length} 项`
                  : ""}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={batchDeletingRooms}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                >
                  {language === "en" ? "Cancel" : "取消"}
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={batchDeletingRooms}
                onClick={() => void handleConfirmBatchDeleteRooms()}
                className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {batchDeletingRooms
                  ? language === "en"
                    ? "Moving to Trash…"
                    : "正在移入回收站…"
                  : language === "en"
                    ? "Move to Trash"
                    : "移入回收站"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Batch Clean Contacts & Groups Confirmation Dialog */}
      <Dialog.Root
        open={Boolean(confirmBatchCleanContacts)}
        onOpenChange={(v) => {
          if (!v && !batchCleaningContacts) {
            setConfirmBatchCleanContacts(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-50 bg-slate-900/32" />
          <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-50 w-[90vw] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
            <div className="mb-3 flex items-center gap-2.5 text-rose-600">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-50">
                <AlertTriangle className="h-5 w-5" />
              </span>
              <Dialog.Title className="text-base font-semibold text-slate-900">
                {(() => {
                  const pCount = confirmBatchCleanContacts?.personas.length || 0;
                  const gCount = confirmBatchCleanContacts?.rooms.length || 0;
                  if (language === "en") {
                    if (pCount > 0 && gCount > 0) {
                      return `Clean up ${pCount} contacts & ${gCount} groups?`;
                    }
                    if (pCount > 0) return `Remove ${pCount} contact${pCount > 1 ? "s" : ""}?`;
                    return `Delete ${gCount} group${gCount > 1 ? "s" : ""}?`;
                  }
                  if (pCount > 0 && gCount > 0) {
                    return `批量清理 ${pCount} 位搭档与 ${gCount} 个群聊？`;
                  }
                  if (pCount > 0) return `移出选中的 ${pCount} 位常驻搭档？`;
                  return `删除选中的 ${gCount} 个群聊？`;
                })()}
              </Dialog.Title>
            </div>
            <p className="mb-3 text-xs leading-relaxed text-slate-600">
              {language === "en"
                ? "Selected partners will be unfollowed from Contacts, and selected groups will be moved to Trash in Settings → Trash."
                : "选中的常驻搭档将移出通讯录，选中的群聊将移入「设置 → 回收站」，历史数据均安全保留。"}
            </p>
            {confirmBatchCleanContacts && (
              <div className="mb-4 max-h-24 overflow-y-auto rounded-xl border border-slate-200/80 bg-slate-50 px-3 py-2 text-[11.5px] leading-relaxed text-slate-600">
                {[
                  ...confirmBatchCleanContacts.rooms.map((r) => r.name),
                  ...confirmBatchCleanContacts.personas.map((p) => p.name),
                ]
                  .slice(0, 5)
                  .join("、")}
                {confirmBatchCleanContacts.rooms.length +
                  confirmBatchCleanContacts.personas.length >
                5
                  ? language === "en"
                    ? ` and ${confirmBatchCleanContacts.rooms.length + confirmBatchCleanContacts.personas.length - 5} more`
                    : ` 等共 ${confirmBatchCleanContacts.rooms.length + confirmBatchCleanContacts.personas.length} 项`
                  : ""}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={batchCleaningContacts}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                >
                  {language === "en" ? "Cancel" : "取消"}
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={batchCleaningContacts}
                onClick={() => void handleConfirmBatchCleanContacts()}
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {batchCleaningContacts
                  ? language === "en"
                    ? "Cleaning…"
                    : "正在清理…"
                  : language === "en"
                    ? "Confirm"
                    : "确认清理"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {/* Esc Stop Active Task Confirmation Dialog */}
      <Dialog.Root
        open={confirmStopTask}
        onOpenChange={(v) => {
          if (!v) setConfirmStopTask(false);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="tedcub-dialog-overlay fixed inset-0 z-50 bg-slate-900/32" />
          <Dialog.Content className="tedcub-dialog-content fixed left-1/2 top-1/2 z-50 w-[90vw] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl outline-none">
            <div className="mb-3 flex items-center gap-2.5 text-amber-600">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-50">
                <AlertTriangle className="h-5 w-5" />
              </span>
              <Dialog.Title className="text-base font-semibold text-slate-900">
                {language === "en"
                  ? "Stop the running task?"
                  : "确认中止正在进行的任务？"}
              </Dialog.Title>
            </div>
            <p className="mb-5 text-xs leading-relaxed text-slate-600">
              {language === "en"
                ? `You pressed Esc while ${selectedRoom?.name ? `"${selectedRoom.name}"` : "this chat"} is still running. Stopping now will interrupt the current generation or workflow; any output produced so far will be preserved.`
                : `检测到按下 Esc，当前「${selectedRoom?.name || "当前对话"}」仍有任务正在进行。确认中止将立即停止当前生成或协同流程；已产出内容会保留，你也可以直接取消并让任务继续运行。`}
            </p>
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  autoFocus
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  {language === "en" ? "Keep Running" : "继续运行"}
                </button>
              </Dialog.Close>
              <button
                type="button"
                onClick={() => {
                  setConfirmStopTask(false);
                  handleStopGeneration();
                }}
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700"
              >
                {language === "en" ? "Stop Task" : "确认中止"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Toaster theme={resolvedTheme} position="top-right" richColors closeButton />
    </>
  );
}
