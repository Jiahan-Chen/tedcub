import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlarmClock,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Coffee,
  Copy,
  FileText,
  Folder,
  GitBranch,
  History,
  Layers,
  Loader2,
  Menu,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pencil,
  Play,
  RotateCcw,
  Square,
  X,
  ZoomIn,
} from "lucide-react";
import {
  type ApprovalDecision,
  type ChatAttachment,
  type ChatMessage,
  type ExecutionStep,
  type GroupOriginContext,
  type HealthInfo,
  type LlmProviderMode,
  type InteractivePromptPayload,
  type PendingApprovalRequest,
  type PermissionProfilePreset,
  type Persona,
  type SopHubSnapshot,
  type VirtualRoom,
} from "../api";
import {
  formatCountdownCapsule,
  formatElapsedStopwatch,
  type RoomResourceActivity,
  type RoomWaitingScheduleSummary,
  useCountdownNowMs,
} from "../plugins/scheduler";
import { handleFramelessTopbarMouseDown, shellBridge } from "../shell-bridge";
import { ChatComposer } from "./ChatComposer";
import { ExecutionTimeline } from "./ExecutionTimeline";
import type { LiveReviewState } from "./GroupReviewStage";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { PermissionPromptCard } from "./PermissionPromptCard";
import { PersonaAvatar } from "./PersonaAvatar";
import {
  InteractivePromptTray,
  type InteractivePromptSubmitDetail,
} from "./InteractivePromptTray";
import { TaskPlanTray, type LiveTaskPlanState } from "./TaskPlanTray";
import {
  extractArtifactsFromMessage,
  isLikelyLocalFilePath,
  normalizeArtifactPath,
} from "../plugins/artifact-extractor";
import {
  FileFormatIcon,
  getCleanFileName,
  InlineFileLink,
  resolveInlineImageUrl,
} from "../utils/file-link";
import {
  extractGroupReviewFromMessage,
  extractSquadPlanFromMessage,
  resolveGroupDefaultSpeakerClient,
  SquadDispatchCard,
  type SquadDelegateSpec,
  type SquadDispatchRunRecord,
  type SquadPlanSpec,
  type SquadRemoveSpec,
} from "../plugins/squad-board";
import type { AppLanguage } from "../i18n";
import { useAppPreferences } from "../preferences";
import { requestOpenRoom } from "../utils/manager-registry";
import {
  formatBubbleTimestamp,
  formatClockTime,
  formatDayDividerLabel,
  formatFullTimestampTooltip,
  shouldShowDayDivider,
  shouldShowWithinDayTimePill,
} from "../utils/chat-time";
import { useFramePacedText } from "../utils/streaming-motion";
import { readRoomContextTelemetry } from "../utils/context-telemetry";
import {
  HEAD_ANCHOR_TOP_GAP_PX,
  computeCappedChaseTarget,
  computeMessageHeadScrollTop,
  computePrependScrollTop,
  computeReadingAnchorFromRects,
  computeRestoredScrollTop,
  computeSmartDownTarget,
  createRoomScrollStore,
  findFirstUnreadAssistantMessageId,
  findLatestMessageHeadId,
  isUnreadEntrySignalReady,
  shouldPersistRoomScrollCleanup,
  shouldShowBackToLatestHeadButton,
  shouldStopAutoChaseOnScroll,
  shouldStopAutoChaseOnWheel,
  shouldUseSmoothScroll,
  type ReadingAnchor,
  type UnreadEntrySignal,
} from "../utils/scroll-anchor";

interface ChatStageProps {
  room: VirtualRoom;
  /** Live pixel width of the center column; triggers pre-paint reading-anchor lock on pane toggle/resize */
  layoutWidthPx?: number;
  /** False while center chat stage is hidden (e.g. switched to Contacts rail, where display:none resets scrollTop to 0) */
  isVisible?: boolean;
  messages: ChatMessage[];
  /** True once `messages` belongs to `room.id` (prevents cross-room scroll anchor pollution) */
  messagesReady?: boolean;
  oldestPrevSegId: string | null;
  hasMoreOlder?: boolean;
  loadingOlder?: boolean;
  nextSegId: string | null;
  viewingSegmentId: string | null;
  viewingSegmentTopic?: string;
  hub: SopHubSnapshot | null;
  health?: HealthInfo | null;
  inputText: string;
  attachments: ChatAttachment[];
  sending: boolean;
  stopping?: boolean;
  streamingText: string;
  streamingSteps: ExecutionStep[];
  taskPlan?: LiveTaskPlanState | null;
  onDismissTaskPlan?: () => void;
  interactivePrompt?: InteractivePromptPayload | null;
  onSubmitInteractivePrompt?: (
    formattedReply: string,
    detail?: InteractivePromptSubmitDetail,
  ) => void | Promise<void>;
  onDismissInteractivePrompt?: () => void;
  pendingApprovals?: PendingApprovalRequest[];
  streamingPersona?: Persona | null;
  streamingBadgeText?: string | null;
  streamingStartedAt?: number | null;
  allPersonas?: Persona[];
  allRooms?: VirtualRoom[];
  runningRoomIds?: string[];
  reviewRunning: boolean;
  liveReview: LiveReviewState | null;
  composerRef?: React.RefObject<HTMLTextAreaElement | null>;
  onInputChange: (val: string) => void;
  onAttachmentsChange: (
    next: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[]),
    targetRoomKey?: string,
  ) => void;
  onSend: () => void;
  onStop: () => void;
  onRequestStopByEsc?: () => void;
  onResolveApproval?: (requestId: string, decision: ApprovalDecision) => Promise<void>;
  onRewindToMessage: (msg: ChatMessage, mode: "after" | "before") => void;
  onContinueAborted: (msg: ChatMessage) => void;
  onLoadOlderSegment: () => void;
  onLoadNextSegment: () => void;
  onBackToLatestSegment: () => void;
  chatInfoOpen?: boolean;
  onOpenInfoSheet: () => void;
  onOpenRenameSheet?: () => void;
  onOpenPersonaProfile: (persona: Persona) => void;
  highlightedMessageId?: string | null;
  onOpenOriginRoom?: (roomId: string, leadPersonaId?: string) => void;
  returnToGroup?: { id: string; name: string } | null;
  onReturnToGroup?: (groupRoomId: string) => void;
  onToggleMobileSidebar: () => void;
  mobileAlertTone?: "attention" | "typing" | null;
  leftSidebarCollapsed?: boolean;
  onExpandLeftSidebar?: () => void;
  enableArtifactPreview?: boolean;
  artifactDrawerOpen?: boolean;
  onToggleArtifactDrawer?: () => void;
  enableMentions?: boolean;
  enableSquadPlugin?: boolean;
  squadBoardOpen?: boolean;
  onOpenSquadBoard?: (groupRoomId?: string) => void;
  onExecuteSquadPlan?: (
    plan: SquadPlanSpec,
    selectedDelegates: SquadDelegateSpec[],
    recordKey: string,
    selectedRemovals?: SquadRemoveSpec[],
  ) => Promise<void>;
  onOpenArtifact?: (path: string, label?: string) => void;
  onSelectModel?: (
    modelId: string,
    mode?: LlmProviderMode,
    effort?: string | null,
  ) => Promise<void> | void;
  onOpenModelSettings?: () => void;
  onForceRollover?: () => Promise<void> | void;
  onOpenTokenOptimization?: () => void;
  onOpenQuotaMonitor?: () => void;
  onSelectAuthPreset?: (preset: PermissionProfilePreset) => Promise<void> | void;
  onOpenAuthSettings?: () => void;
  onTogglePreventSleep?: (roomId: string, nextValue: boolean) => Promise<void> | void;
  waitingSchedule?: RoomWaitingScheduleSummary | null;
  roomResourceActivity?: RoomResourceActivity | null;
  onOpenScheduler?: (opts?: {
    mode?: "notify" | "execute";
    roomId?: string;
    taskId?: string;
  }) => void;
  onAcknowledgeUnread?: (roomId: string) => void;
  unreadEntrySignal?: UnreadEntrySignal | null;
  messagesFreshVersion?: number;
  onConsumeUnreadEntry?: (roomId: string) => void;
  onNotice?: (message: string) => void;
}

function ChatDayDivider({ label }: { label: string }) {
  if (!label) return null;
  return (
    <div
      role="separator"
      aria-label={label}
      className="my-1.5 flex items-center gap-3 select-none"
    >
      <div className="h-px flex-1 bg-gradient-to-r from-transparent via-slate-200/90 to-slate-200/90" />
      <span className="shrink-0 rounded-full border border-slate-200/80 bg-white/90 px-3 py-0.5 text-[11px] font-medium tracking-tight text-slate-500 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        {label}
      </span>
      <div className="h-px flex-1 bg-gradient-to-l from-transparent via-slate-200/90 to-slate-200/90" />
    </div>
  );
}

function ChatTimeClusterPill({ label }: { label: string }) {
  if (!label) return null;
  return (
    <div className="flex justify-center py-0.5 select-none">
      <span className="rounded-full bg-slate-200/65 px-2.5 py-0.5 font-mono text-[10.5px] text-slate-500">
        {label}
      </span>
    </div>
  );
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Mainstream AI-tool style collapsible user bubble body:
 * - Keeps long user prompts compact while always showing an explicit Expand/Collapse pill
 *   so users NEVER mistake a collapsed long message for truncated/missing content.
 */
const USER_BUBBLE_COLLAPSED_PX = 216;
const USER_BUBBLE_TRIGGER_PX = 260;

function CollapsibleUserMessage({
  content,
  onOpenArtifact,
}: {
  content: string;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const { language, fontScale } = useAppPreferences();
  const isEn = language === "en";
  const [expanded, setExpanded] = useState(false);
  const [isCollapsible, setIsCollapsible] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const collapsedMaxPx = Math.round(USER_BUBBLE_COLLAPSED_PX * fontScale);
  const triggerMaxPx = Math.round(USER_BUBBLE_TRIGGER_PX * fontScale);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      setIsCollapsible(el.scrollHeight > triggerMaxPx);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [content, triggerMaxPx]);

  const collapsed = isCollapsible && !expanded;

  const handleToggle = () => {
    if (!isCollapsible) return;
    const sel = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
    if (sel && sel.length > 0) return;
    setExpanded((prev) => !prev);
  };

  return (
    <div className="min-w-0">
      <div
        ref={bodyRef}
        onClick={handleToggle}
        style={
          collapsed
            ? {
                maxHeight: `${collapsedMaxPx}px`,
              }
            : undefined
        }
        className={`relative break-words [overflow-wrap:anywhere] text-[14px] leading-relaxed ${
          isCollapsible ? "cursor-pointer" : ""
        } ${collapsed ? "overflow-hidden tedcub-user-bubble-collapsed-body" : ""}`}
      >
        <MarkdownRenderer
          text={content}
          onDark
          preserveLineBreaks
          onOpenArtifact={onOpenArtifact}
        />
      </div>
      {isCollapsible && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((prev) => !prev);
          }}
          className="mt-1.5 inline-flex items-center gap-1 rounded-md bg-white/15 px-2 py-0.5 text-[11px] font-medium text-white/95 transition hover:bg-white/25 hover:text-white"
        >
          {expanded ? (
            <>
              <ChevronUp className="h-3 w-3" />
              <span>{isEn ? "Collapse" : "收起"}</span>
            </>
          ) : (
            <>
              <ChevronDown className="h-3 w-3" />
              <span>
                {isEn
                  ? `Show full message (${content.length} chars)`
                  : `展开全文（共 ${content.length} 字）`}
              </span>
            </>
          )}
        </button>
      )}
    </div>
  );
}

function MessageAttachments({
  attachments,
  isUser,
  onPreviewImage,
  onOpenArtifact,
}: {
  attachments?: ChatAttachment[];
  isUser: boolean;
  onPreviewImage: (url: string, name: string) => void;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  if (!attachments || attachments.length === 0) return null;
  return (
    <div className={`mb-2 flex flex-wrap gap-2 ${isUser ? "justify-end" : "justify-start"}`}>
      {attachments.map((att) => {
        const targetPath = att.localPath || att.url;
        const cleanName = getCleanFileName(targetPath || att.name, att.name, {
          alreadyNormalized: Boolean(att.localPath),
        });
        if (att.kind === "folder") {
          return (
            <button
              key={att.id}
              type="button"
              onClick={() => {
                if (att.localPath) {
                  void shellBridge.revealInFileManager(att.localPath);
                }
              }}
              title={att.localPath || cleanName}
              className={`inline-flex max-w-[260px] cursor-pointer items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-left text-xs transition ${
                isUser
                  ? "border-amber-200/85 bg-amber-50/90 text-amber-800 hover:border-amber-300 hover:bg-amber-100/80"
                  : "border-slate-200 bg-white text-amber-700 hover:border-amber-300 hover:bg-amber-50/50"
              }`}
            >
              <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
              <span className="truncate font-medium">{cleanName}</span>
            </button>
          );
        }
        const imageSrc =
          att.kind === "image"
            ? att.url ||
              (att.localPath
                ? resolveInlineImageUrl(att.localPath, { alreadyNormalized: true })
                : "")
            : "";
        return att.kind === "image" && imageSrc ? (
          <div
            key={att.id}
            className="overflow-hidden rounded-lg border border-slate-200/85 bg-white/95 shadow-2xs transition hover:border-blue-300/90 hover:shadow-xs"
          >
            <button
              type="button"
              onClick={() => {
                const openTarget = att.localPath || imageSrc;
                if (onOpenArtifact) onOpenArtifact(openTarget, cleanName);
                else onPreviewImage(imageSrc, cleanName);
              }}
              title={att.localPath || cleanName}
              className="block cursor-pointer transition hover:opacity-90"
            >
              <img
                src={imageSrc}
                alt={cleanName}
                className="block h-auto max-h-20 w-auto max-w-[140px] object-contain"
              />
            </button>
          </div>
        ) : onOpenArtifact && targetPath ? (
          <button
            key={att.id}
            type="button"
            onClick={() => onOpenArtifact(targetPath, cleanName)}
            title={att.localPath || cleanName}
            className={`inline-flex max-w-[260px] cursor-pointer items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-left text-xs transition ${
              isUser
                ? "border-blue-200/85 bg-blue-50/90 text-blue-700 hover:border-blue-300 hover:bg-blue-100/80"
                : "border-slate-200 bg-white text-blue-600 hover:border-blue-300 hover:bg-blue-50/50"
            }`}
          >
            <FileFormatIcon pathOrName={targetPath || cleanName} onDark={false} className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-medium">{cleanName}</span>
          </button>
        ) : (
          <a
            key={att.id}
            href={att.url || "#"}
            target="_blank"
            rel="noreferrer"
            className={`inline-flex max-w-[260px] items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition ${
              isUser
                ? "border-blue-200/85 bg-blue-50/90 text-blue-700 hover:border-blue-300 hover:bg-blue-100/80"
                : "border-slate-200 bg-white text-blue-600 hover:bg-slate-50"
            }`}
          >
            <FileFormatIcon pathOrName={cleanName} onDark={false} className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-medium">{cleanName}</span>
          </a>
        );
      })}
    </div>
  );
}

function CopyBubbleButton({
  text,
  alignRight = false,
}: {
  text: string;
  alignRight?: boolean;
}) {
  const { t } = useAppPreferences();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard write unavailable; ignore silently without intrusive popup
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={t("common.copy")}
      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-slate-400 transition hover:bg-slate-200/60 hover:text-slate-700 ${
        alignRight ? "flex-row-reverse" : ""
      }`}
    >
      {copied ? (
        <Check className="h-3 w-3 text-emerald-600" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
      <span>{copied ? t("common.copied") : t("common.copy")}</span>
    </button>
  );
}

function GroupOriginContextCard({
  origin,
  onOpenOriginRoom,
  onOpenArtifact,
}: {
  origin: GroupOriginContext;
  onOpenOriginRoom?: (roomId: string, leadPersonaId?: string) => void;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const { language } = useAppPreferences();
  const isEn = language === "en";
  const [expanded, setExpanded] = useState(false);

  const firstUser =
    origin.excerpts.find((e) => e.role === "user") || origin.excerpts[0] || null;
  const firstPreview = firstUser
    ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 72)
    : "";

  return (
    <div className="mx-auto w-full max-w-4xl rounded-2xl border border-slate-200/80 bg-slate-50/75 text-left shadow-2xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2.5 px-3.5 py-2.5 text-left transition hover:bg-slate-100/70 rounded-2xl"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-slate-700">
            <History className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <span className="truncate">
              {isEn
                ? `Earlier 1-on-1 with ${origin.leadPersonaName} (${origin.totalTurns} messages)`
                : `前期与「${origin.leadPersonaName}」的单聊脉络（共 ${origin.totalTurns} 条）`}
            </span>
          </div>
          {!expanded && firstPreview && (
            <p className="mt-0.5 truncate pl-5 text-[11px] text-slate-500">
              {isEn ? `Earliest prompt: ${firstPreview}` : `最早提问：${firstPreview}`}
              {firstUser && firstUser.content.length > 72 ? "…" : ""}
            </p>
          )}
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-slate-500">
          <span>{expanded ? (isEn ? "Collapse" : "收起") : isEn ? "View" : "展开前情"}</span>
          {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-slate-200/70 px-3.5 py-3">
          <div className="max-h-72 space-y-2.5 overflow-y-auto pr-1">
            {origin.excerpts.map((item, idx) => (
              <div
                key={`${item.role}_${idx}`}
                className="rounded-xl border border-slate-200/70 bg-white px-3 py-2 text-xs leading-relaxed"
              >
                <div className="mb-1 flex items-center justify-between gap-2 text-[10.5px]">
                  <span
                    className={`font-semibold ${
                      item.role === "user" ? "text-blue-600" : "text-slate-700"
                    }`}
                  >
                    {item.role === "user" ? (isEn ? "Me" : "我") : item.speakerName}
                  </span>
                  {item.createdAt && (
                    <span className="text-slate-400">{formatClockTime(item.createdAt)}</span>
                  )}
                </div>
                <div className="text-slate-700">
                  <MarkdownRenderer
                    text={item.content}
                    preserveLineBreaks
                    onOpenArtifact={onOpenArtifact}
                  />
                </div>
              </div>
            ))}
          </div>
          {origin.sourceRoomId && onOpenOriginRoom && (
            <div className="mt-2.5 flex justify-end border-t border-slate-200/60 pt-2">
              <button
                type="button"
                onClick={() => onOpenOriginRoom(origin.sourceRoomId!, origin.leadPersonaId)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 transition hover:text-blue-700"
              >
                <span>
                  {isEn
                    ? `Open full 1-on-1 chat with ${origin.leadPersonaName}`
                    : `回到「${origin.leadPersonaName}」单聊查看完整上下文`}
                </span>
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const LiveStreamingReplyBubble = React.memo(function LiveStreamingReplyBubble({
  streamingText,
  sending,
  roomId,
  language,
  enableSquadPlugin,
  onOpenArtifact,
}: {
  streamingText: string;
  sending: boolean;
  roomId: string;
  language: AppLanguage;
  enableSquadPlugin: boolean;
  onOpenArtifact?: (path: string, label?: string) => void;
}) {
  const smoothStreamingText = useFramePacedText(streamingText, sending, {
    baseCps: 95,
    backlogFactor: 5.0,
    maxCps: 2200,
    minIntervalMs: 28,
  });

  if (!smoothStreamingText) return null;

  const liveSquad = enableSquadPlugin
    ? extractSquadPlanFromMessage(smoothStreamingText, language)
    : { displayMarkdown: smoothStreamingText, plan: null, streamingDraftPending: false };
  const liveReviewDraft = enableSquadPlugin
    ? extractGroupReviewFromMessage(liveSquad.displayMarkdown, language)
    : { displayMarkdown: liveSquad.displayMarkdown, reviewPlan: null, streamingDraftPending: false };

  return (
    <div className="w-full min-w-0 py-0.5 text-slate-800">
      {liveReviewDraft.displayMarkdown && (
        <MarkdownRenderer
          text={liveReviewDraft.displayMarkdown}
          streaming
          onOpenArtifact={onOpenArtifact}
        />
      )}
      {(liveSquad.streamingDraftPending || liveReviewDraft.streamingDraftPending) && (
        <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px] font-medium text-slate-500 ring-1 ring-slate-200/70">
          <Loader2 className="h-3 w-3 animate-spin text-indigo-500" />
          <span>
            {liveReviewDraft.streamingDraftPending
              ? language === "en"
                ? "Assigning focused review angles…"
                : "正在为成员分配错位审阅焦点…"
              : language === "en"
                ? "Preparing team plan…"
                : "正在整理群聊分工方案…"}
          </span>
        </div>
      )}
      {liveSquad.plan && (
        <SquadDispatchCard
          recordKey={`${roomId}:streaming`}
          plan={liveSquad.plan}
          disabled
        />
      )}
    </div>
  );
});

const LEGACY_INFLIGHT_TRAILER_RE =
  /\n*---\n⏸️\s*(?:App restarted mid-response\. Use the option below to resume from this checkpoint\.|应用重启，本轮输出在此中断。可通过下方卡片从断点继续完成。)\s*$/;
const INFLIGHT_PRETEXT_ONLY_RE =
  /^(?:⏸️\s*)?(?:App restarted (?:while processing(?:\s*\(\d+ step\(s\) completed\))?\. Use the option below to resume\.|\(\d+ step\(s\) completed\)\.|while processing\.)|应用重启，本轮在前置步骤中中断（已完成 \d+ 步）。可通过下方卡片从断点继续。|任务因软件重启中断（已完成 \d+ 步）。|任务因软件重启中断。)\s*$/;

function formatRestartRecoveredMarkdown(
  rawText: string,
  hasSteps: boolean,
  language: AppLanguage,
): string {
  const strippedTrailer = rawText.replace(LEGACY_INFLIGHT_TRAILER_RE, "").trimEnd();
  if (INFLIGHT_PRETEXT_ONLY_RE.test(strippedTrailer.trim())) {
    if (hasSteps) return "";
    return language === "en" ? "Task interrupted by restart." : "任务因软件重启中断。";
  }
  return strippedTrailer;
}

const ChatMessageList = React.memo(function ChatMessageList({
  messages,
  room,
  isGroup,
  activePersona,
  personaMap,
  isViewingHistoricalSegment,
  sending,
  reviewRunning,
  enableArtifactPreview,
  enableSquadPlugin,
  highlightedMessageId,
  onOpenPersonaProfile,
  onOpenOriginRoom,
  onPreviewImage,
  onOpenArtifact,
  onOpenSquadBoard,
  onExecuteSquadPlan,
  onRewindToMessage,
  onContinueAborted,
}: {
  messages: ChatMessage[];
  room: VirtualRoom;
  isGroup: boolean;
  activePersona: Persona | null;
  personaMap: Map<string, Persona>;
  isViewingHistoricalSegment: boolean;
  sending: boolean;
  reviewRunning: boolean;
  enableArtifactPreview: boolean;
  enableSquadPlugin?: boolean;
  highlightedMessageId?: string | null;
  onOpenPersonaProfile: (persona: Persona) => void;
  onOpenOriginRoom?: (roomId: string, leadPersonaId?: string) => void;
  onPreviewImage: (url: string, name: string) => void;
  onOpenArtifact?: (path: string, label?: string) => void;
  onOpenSquadBoard?: (groupRoomId?: string) => void;
  onExecuteSquadPlan?: (
    plan: SquadPlanSpec,
    selectedDelegates: SquadDelegateSpec[],
    recordKey: string,
    selectedRemovals?: SquadRemoveSpec[],
  ) => Promise<void>;
  onRewindToMessage: (msg: ChatMessage, mode: "after" | "before") => void;
  onContinueAborted: (msg: ChatMessage) => void;
}) {
  const { language, t } = useAppPreferences();

  const resolvePersonaForMessage = (msg: ChatMessage): Persona | null => {
    if (msg.personaId && personaMap.has(msg.personaId)) {
      return personaMap.get(msg.personaId) || null;
    }
    if (!isGroup) return room.personas[0] || null;
    if (msg.personaName) {
      return {
        id: msg.personaId || `inline_${msg.id}`,
        name: msg.personaName,
        avatar: msg.personaAvatar || "🤖",
        role: msg.meta?.personaRole || "群成员",
        bio: msg.meta?.personaRole || "群内协作搭档",
        systemPrompt: "",
        accentColor: "#2563EB",
        profileInitialized: true,
      };
    }
    return activePersona;
  };

  return (
    <>
      {messages.map((msg, idx) => {
        const prevMsg = idx > 0 ? messages[idx - 1] : undefined;
        const showDayDivider = shouldShowDayDivider(prevMsg?.createdAt, msg.createdAt);
        const showTimeCluster =
          !showDayDivider && shouldShowWithinDayTimePill(prevMsg?.createdAt, msg.createdAt);

        if (msg.role === "system") {
          const originContext =
            msg.meta?.kind === "group_origin_context" ? msg.meta.originContext : undefined;
          return (
            <React.Fragment key={msg.id}>
              {showDayDivider && (
                <ChatDayDivider label={formatDayDividerLabel(msg.createdAt, language)} />
              )}
              {showTimeCluster && (
                <ChatTimeClusterPill label={formatClockTime(msg.createdAt)} />
              )}
              {originContext && originContext.excerpts?.length > 0 ? (
                <div data-message-id={msg.id}>
                  <GroupOriginContextCard
                    origin={originContext}
                    onOpenOriginRoom={onOpenOriginRoom}
                    onOpenArtifact={onOpenArtifact}
                  />
                </div>
              ) : (
                <div data-message-id={msg.id} className="flex justify-center">
                  <div className="max-w-3xl rounded-2xl bg-slate-200/60 px-3.5 py-1.5 text-center text-[11.5px] leading-relaxed text-slate-500 break-words">
                    {msg.content}
                  </div>
                </div>
              )}
            </React.Fragment>
          );
        }

        const isUser = msg.role === "user";
        const isReviewTopic = msg.meta?.kind === "group_review_topic";
        const isReviewOpinion = msg.meta?.kind === "group_review_opinion";
        const isRestartRecovered =
          !isUser && Boolean(msg.meta?.interactivePrompt?.id?.startsWith("inflight_resume:"));
        const isAbortedReply = !isUser && Boolean(msg.meta?.aborted) && !isRestartRecovered;
        const isTempMsg =
          msg.id.startsWith("temp_") || msg.id.startsWith("reattach_temp_");
        const isLatestMessage = idx === messages.length - 1 && !isViewingHistoricalSegment;
        const msgPersona = !isUser ? resolvePersonaForMessage(msg) : null;
        const isUnknownMsgPersona = !isGroup && msgPersona?.profileInitialized === false;
        const msgAvatar = msgPersona?.avatar || msg.personaAvatar;

        return (
          <React.Fragment key={msg.id}>
            {showDayDivider && (
              <ChatDayDivider label={formatDayDividerLabel(msg.createdAt, language)} />
            )}
            {showTimeCluster && (
              <ChatTimeClusterPill label={formatClockTime(msg.createdAt)} />
            )}

            <div
              data-message-id={msg.id}
              className={`group/msg flex w-full min-w-0 gap-2.5 rounded-2xl transition-colors duration-300 ${
                isUser ? "flex-row-reverse" : "flex-row"
              } ${
                highlightedMessageId === msg.id
                  ? "bg-blue-50/80 p-2 -mx-2 ring-1 ring-blue-300/80"
                  : ""
              }`}
            >
              {/* Avatar (Click to view WeChat-style Persona Profile) */}
              {isUser ? (
                <div className="tedcub-user-avatar flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-xs font-medium">
                  {t("common.me")}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    if (msgPersona) onOpenPersonaProfile(msgPersona);
                  }}
                  title={`查看 ${msg.personaName || msgPersona?.name || "搭档"} 的资料`}
                  className="h-8 w-8 shrink-0 rounded-xl shadow-2xs transition hover:scale-[1.04]"
                >
                  <PersonaAvatar
                    avatar={msgAvatar}
                    name={msg.personaName || msgPersona?.name}
                    unknown={isUnknownMsgPersona}
                    className="h-8 w-8 rounded-xl"
                    emojiClassName="text-base"
                  />
                </button>
              )}

              {/* Bubble / Article Column (Strict min-w-0 to prevent horizontal overflow) */}
              <div
                className={`flex min-w-0 flex-col ${
                  isUser
                    ? "max-w-[88%] items-end sm:max-w-[84%]"
                    : "flex-1 items-start"
                }`}
              >
                {/* 派单胶囊 / 派单·回执跳转 */}
                {(msg.meta?.source === "dispatch" && msg.meta.fromRoomId) ||
                (msg.meta?.workspaceEvent && msg.meta.targetRoomId) ? (
                  <button
                    type="button"
                    onClick={() =>
                      requestOpenRoom(
                        (msg.meta?.source === "dispatch" ? msg.meta.fromRoomId : msg.meta?.targetRoomId) || "",
                      )
                    }
                    title="点击跳转到对应聊天"
                    className="mb-1 inline-flex max-w-full items-center gap-1 self-start rounded-full border border-rose-200/80 bg-rose-50/80 px-2 py-0.5 text-[10.5px] font-medium text-rose-700 transition hover:bg-rose-100/80"
                    style={isUser ? { alignSelf: "flex-end" } : undefined}
                  >
                    <span className="truncate">
                      {msg.meta?.source === "dispatch"
                        ? `📨 ${msg.meta.fromPersonaName || "主管"} 派单`
                        : msg.meta?.workspaceEvent === "dispatch_out"
                          ? `📨 派单 · ${msg.meta.targetName || ""}`
                          : msg.meta?.workspaceEvent === "dispatch_receipt"
                            ? `📬 回执 · ${msg.meta.targetName || ""}`
                            : `🗂 ${msg.meta?.targetName || "工作区操作"}`}
                    </span>
                    <span>↗</span>
                  </button>
                ) : null}

                {/* Name Row (only show in group or for review cards) */}
                {!isUser && (isGroup || isReviewOpinion) && (
                  <div className="mb-1 flex max-w-full items-center gap-1.5 px-0.5 text-[11px] text-slate-400">
                    <span className="truncate font-medium text-slate-500">
                      {msg.personaName || msgPersona?.name || "搭档"}
                    </span>
                    {isReviewOpinion && (
                      <span className="shrink-0 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600">
                        {t("chat.crossReviewBadge")}
                      </span>
                    )}
                  </div>
                )}

                {/* Calm single-line collapsible thinking record */}
                {!isUser && msg.meta?.steps && msg.meta.steps.length > 0 && (
                  <ExecutionTimeline
                    steps={msg.meta.steps}
                    sopActivation={msg.meta.sopActivation}
                    totalDurationMs={msg.meta.durationMs}
                  />
                )}

                {/* Attachments above text */}
                <MessageAttachments
                  attachments={msg.attachments}
                  isUser={isUser}
                  onPreviewImage={onPreviewImage}
                  onOpenArtifact={onOpenArtifact}
                />

                {/* Message Body: User right-aligned bubble; AI left-aligned article-style prose */}
                {(() => {
                  if (isUser) {
                    return (
                      <div className="tedcub-user-bubble min-w-0 max-w-full overflow-hidden rounded-2xl px-3.5 py-2.5">
                        {isReviewTopic && (
                          <div className="mb-1 inline-flex items-center gap-1 rounded-full bg-white/18 px-2 py-0.5 text-[10.5px] font-medium text-white/95">
                            <span>📢 @所有人 {t("chat.crossReviewBadge")}</span>
                          </div>
                        )}
                        <CollapsibleUserMessage
                          content={msg.content}
                          onOpenArtifact={onOpenArtifact}
                        />
                      </div>
                    );
                  }

                  const squadParsed = enableSquadPlugin
                    ? extractSquadPlanFromMessage(msg.content, language)
                    : { displayMarkdown: msg.content, plan: null, streamingDraftPending: false };
                  const reviewParsed = enableSquadPlugin
                    ? extractGroupReviewFromMessage(squadParsed.displayMarkdown, language)
                    : {
                        displayMarkdown: squadParsed.displayMarkdown,
                        reviewPlan: null,
                        streamingDraftPending: false,
                      };
                  const displayMarkdown = isRestartRecovered
                    ? formatRestartRecoveredMarkdown(
                        reviewParsed.displayMarkdown,
                        Boolean(msg.meta?.steps && msg.meta.steps.length > 0),
                        language,
                      )
                    : reviewParsed.displayMarkdown;
                  const hasBodyMarkdown = displayMarkdown.trim().length > 0;
                  // Only surface tool-step artifacts that weren't already rendered inline in the message text
                  const stepOnlyArtifacts = onOpenArtifact
                    ? extractArtifactsFromMessage(msg).filter((a) => a.source === "tool-step")
                    : [];
                  const hasSquadCard = Boolean(enableSquadPlugin && squadParsed.plan);

                  if (
                    !isReviewOpinion &&
                    !isReviewTopic &&
                    !hasBodyMarkdown &&
                    !hasSquadCard &&
                    stepOnlyArtifacts.length === 0 &&
                    !isAbortedReply
                  ) {
                    return null;
                  }

                  const recordKey = `${room.id}:${msg.id}`;
                  return (
                    <div
                      className={`min-w-0 ${
                        isReviewOpinion
                          ? "w-full overflow-hidden rounded-2xl border border-indigo-200/80 bg-[#f8fafc] px-4 py-3 text-slate-800 shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
                          : "w-full py-0.5 text-slate-800"
                      }`}
                    >
                      {isReviewTopic && (
                        <div className="mb-1 inline-flex items-center gap-1 rounded-full bg-white/18 px-2 py-0.5 text-[10.5px] font-medium text-white/95">
                          <span>📢 @所有人 {t("chat.crossReviewBadge")}</span>
                        </div>
                      )}
                      {hasBodyMarkdown && (
                        <MarkdownRenderer
                          text={displayMarkdown}
                          onOpenArtifact={onOpenArtifact}
                        />
                      )}
                      {hasSquadCard && squadParsed.plan && (
                        <SquadDispatchCard
                          recordKey={recordKey}
                          plan={squadParsed.plan}
                          disabled={sending || reviewRunning}
                          onExecute={
                            onExecuteSquadPlan
                              ? (p, sel, rem) => onExecuteSquadPlan(p, sel, recordKey, rem)
                              : undefined
                          }
                          onOpenBoard={onOpenSquadBoard}
                        />
                      )}
                      {onOpenArtifact && stepOnlyArtifacts.length > 0 && (
                        <div
                          className={`flex flex-wrap gap-2 text-[12.5px] ${
                            hasBodyMarkdown
                              ? "mt-2.5 border-t border-slate-200/70 pt-2"
                              : "mt-1"
                          }`}
                        >
                          {stepOnlyArtifacts.slice(0, 6).map((art) => {
                            const cleanName = getCleanFileName(art.path, art.label, {
                              alreadyNormalized: true,
                            });
                            return (
                              <InlineFileLink
                                key={art.path}
                                targetPath={art.path}
                                alreadyNormalized
                                label={cleanName}
                                onOpenArtifact={onOpenArtifact}
                              />
                            );
                          })}
                        </div>
                      )}
                      {isAbortedReply && (
                        <div className="mt-2 inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 ring-1 ring-amber-200/80">
                          <Square className="h-2.5 w-2.5 fill-current" />
                          <span>{t("chat.stoppedBadge")}</span>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Subtle Footer under EVERY bubble: Timestamp + AI Control Actions */}
                <div
                  className={`mt-1 flex flex-wrap items-center gap-1.5 px-0.5 text-[10.5px] text-slate-400 ${
                    isUser ? "flex-row-reverse" : "flex-row"
                  }`}
                >
                  <span
                    className="font-mono"
                    title={formatFullTimestampTooltip(msg.createdAt)}
                  >
                    {formatBubbleTimestamp(msg.createdAt, language)}
                    {msg.meta?.model ? ` · ${msg.meta.model}` : ""}
                  </span>
                  <CopyBubbleButton text={msg.content} alignRight={isUser} />

                  {/* Unified Rewind button on both User and AI messages */}
                  {!isTempMsg && !sending && !reviewRunning && (
                    <button
                      type="button"
                      onClick={() => onRewindToMessage(msg, "before")}
                      title={t("chat.rewindTitle")}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-slate-400 opacity-0 transition hover:bg-slate-200/60 hover:text-slate-700 group-hover/msg:opacity-100"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>{t("chat.rewind")}</span>
                    </button>
                  )}

                  {/* Aborted AI reply shortcut: Continue generation right away */}
                  {isAbortedReply && isLatestMessage && !sending && !reviewRunning && (
                    <button
                      type="button"
                      onClick={() => onContinueAborted(msg)}
                      title={t("chat.continueGenTitle")}
                      className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-white transition hover:bg-slate-800"
                    >
                      <Play className="h-2.5 w-2.5 fill-current" />
                      <span>{t("chat.continueGen")}</span>
                    </button>
                  )}
                </div>
              </div>
              {/* Symmetric right spacer matching the left w-8 avatar + gap-2.5 so AI prose has equal left/right margins */}
              {!isUser && <div className="w-8 shrink-0" aria-hidden="true" />}
            </div>
          </React.Fragment>
        );
      })}
    </>
  );
});

const roomScrollStore = createRoomScrollStore(120);
const EMPTY_PERSONAS: Persona[] = [];
const EMPTY_ROOMS: VirtualRoom[] = [];
const EMPTY_STRING_LIST: string[] = [];

export function ChatStage({
  room,
  layoutWidthPx,
  isVisible = true,
  messages,
  messagesReady = true,
  oldestPrevSegId,
  hasMoreOlder = false,
  loadingOlder = false,
  nextSegId,
  viewingSegmentId,
  viewingSegmentTopic,
  hub,
  health,
  inputText,
  attachments,
  sending,
  stopping = false,
  streamingText,
  streamingSteps,
  taskPlan = null,
  onDismissTaskPlan,
  interactivePrompt = null,
  onSubmitInteractivePrompt,
  onDismissInteractivePrompt,
  pendingApprovals = [],
  streamingPersona,
  streamingBadgeText = null,
  streamingStartedAt = null,
  allPersonas = EMPTY_PERSONAS,
  allRooms = EMPTY_ROOMS,
  runningRoomIds = EMPTY_STRING_LIST,
  reviewRunning,
  liveReview,
  composerRef,
  onInputChange,
  onAttachmentsChange,
  onSend,
  onStop,
  onRequestStopByEsc,
  onResolveApproval,
  onRewindToMessage,
  onContinueAborted,
  onLoadOlderSegment,
  onLoadNextSegment,
  onBackToLatestSegment,
  chatInfoOpen = false,
  onOpenInfoSheet,
  onOpenRenameSheet,
  onOpenPersonaProfile,
  highlightedMessageId = null,
  onOpenOriginRoom,
  returnToGroup = null,
  onReturnToGroup,
  onToggleMobileSidebar,
  mobileAlertTone = null,
  leftSidebarCollapsed = false,
  onExpandLeftSidebar,
  enableArtifactPreview = true,
  artifactDrawerOpen = false,
  onToggleArtifactDrawer,
  enableMentions = true,
  enableSquadPlugin = false,
  squadBoardOpen = false,
  onOpenSquadBoard,
  onExecuteSquadPlan,
  onOpenArtifact,
  onSelectModel,
  onOpenModelSettings,
  onForceRollover,
  onOpenTokenOptimization,
  onOpenQuotaMonitor,
  onSelectAuthPreset,
  onOpenAuthSettings,
  onTogglePreventSleep,
  waitingSchedule = null,
  roomResourceActivity = null,
  onOpenScheduler,
  onAcknowledgeUnread,
  unreadEntrySignal = null,
  messagesFreshVersion = 0,
  onConsumeUnreadEntry,
  onNotice,
}: ChatStageProps) {
  const isGroup = room.kind === "group" || room.personas.length > 1;
  const preventSleepEnabled = Boolean(room.preventSleep);
  const roomContextTelemetry = useMemo(() => readRoomContextTelemetry(room), [room]);

  const isRoomProcessRunning = useMemo(() => {
    if (sending || reviewRunning) return true;
    if (runningRoomIds.includes(room.id)) return true;
    if (room.kind === "group") {
      const runningSet = new Set(runningRoomIds);
      if (allRooms.some((r) => r.parentGroupId === room.id && runningSet.has(r.id))) {
        return true;
      }
    }
    return false;
  }, [allRooms, reviewRunning, room.id, room.kind, runningRoomIds, sending]);
  const isPreventSleepLive = preventSleepEnabled && isRoomProcessRunning;
  const activeBackgroundOrWait = !isRoomProcessRunning
    ? roomResourceActivity ??
      (waitingSchedule
        ? {
            kind: "waiting_schedule" as const,
            roomId: waitingSchedule.roomId,
            title: waitingSchedule.title,
            count: waitingSchedule.count,
            taskId: waitingSchedule.taskId,
            nextRunAtMs: waitingSchedule.nextRunAtMs,
            startedAtMs: waitingSchedule.jobStartedAtMs,
          }
        : null)
    : null;
  const showWaitingScheduleCapsule = Boolean(activeBackgroundOrWait);
  const headerCountdownNowMs = useCountdownNowMs(showWaitingScheduleCapsule);
  const activePersona: Persona | null =
    room.personas.find((p) => p.id === room.activePersonaId) || room.personas[0] || null;
  const defaultGroupSpeaker = useMemo(
    () => (isGroup ? resolveGroupDefaultSpeakerClient(room) : null),
    [isGroup, room],
  );
  const isViewingHistoricalSegment = Boolean(
    viewingSegmentId && nextSegId && viewingSegmentId !== room.activeSegmentId,
  );

  const personaMap = useMemo(() => {
    const map = new Map<string, Persona>();
    for (const p of allPersonas) map.set(p.id, p);
    for (const p of room.personas) map.set(p.id, p);
    return map;
  }, [allPersonas, room.personas]);

  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const scrollContentRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const initialScrollSettledRef = useRef<boolean>(false);
  const settledForRoomIdRef = useRef<string | null>(null);
  const autoLoadLockRef = useRef<boolean>(false);
  const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const readingAnchorRef = useRef<ReadingAnchor>({ pinnedBottom: true });
  const fallbackScrollTopRef = useRef<number | null>(null);
  const isResizeLockActiveRef = useRef<boolean>(false);
  const resizeLockTimerRef = useRef<number | null>(null);
  const isRoomRestoreLockActiveRef = useRef<boolean>(false);
  const roomRestoreLockTimerRef = useRef<number | null>(null);
  const lastContainerSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const wasContainerCollapsedRef = useRef<boolean>(false);
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState(false);
  const [showBackToHeadBtn, setShowBackToHeadBtn] = useState(false);
  const backToHeadHideTimerRef = useRef<number | null>(null);
  const backToHeadHoveredRef = useRef<boolean>(false);
  const wasAtBottomRef = useRef<boolean>(true);
  const lastFloatingBtnKindRef = useRef<"unread-down" | "down" | "up">("down");
  const latestMessageHeadId = useMemo(
    () => findLatestMessageHeadId(messages),
    [messages],
  );
  const latestMessageHeadIdRef = useRef<string | null>(null);
  latestMessageHeadIdRef.current = latestMessageHeadId;
  const [pendingNewReplyAnchorId, setPendingNewReplyAnchorId] = useState<string | null>(null);
  const pendingNewReplyAnchorIdRef = useRef<string | null>(null);
  pendingNewReplyAnchorIdRef.current = pendingNewReplyAnchorId;
  const turnFirstReplyAnchorIdRef = useRef<string | null>(null);
  const turnHeadCapActiveRef = useRef<boolean>(false);
  const prevSeenMessagesRef = useRef<{ roomId: string; ids: Set<string>; initialized: boolean }>({
    roomId: "",
    ids: new Set(),
    initialized: false,
  });
  const [previewImage, setPreviewImage] = useState<{ url: string; name: string } | null>(null);
  const highlightedMessageIdRef = useRef<string | null>(highlightedMessageId);
  highlightedMessageIdRef.current = highlightedMessageId;
  const roomIdRef = useRef<string>(room.id);
  roomIdRef.current = room.id;
  const messagesReadyRef = useRef<boolean>(messagesReady);
  messagesReadyRef.current = messagesReady;
  const isViewingHistoricalSegmentRef = useRef<boolean>(isViewingHistoricalSegment);
  isViewingHistoricalSegmentRef.current = isViewingHistoricalSegment;

  const releaseRoomRestoreLock = useCallback(() => {
    isRoomRestoreLockActiveRef.current = false;
    if (roomRestoreLockTimerRef.current !== null) {
      window.clearTimeout(roomRestoreLockTimerRef.current);
      roomRestoreLockTimerRef.current = null;
    }
  }, []);

  const persistCurrentRoomScroll = useCallback((el: HTMLElement | null) => {
    const rid = roomIdRef.current;
    if (
      !el ||
      !rid ||
      !messagesReadyRef.current ||
      settledForRoomIdRef.current !== rid ||
      isViewingHistoricalSegmentRef.current ||
      Boolean(highlightedMessageIdRef.current)
    ) {
      return;
    }
    roomScrollStore.save(rid, {
      anchor: readingAnchorRef.current,
      scrollTop: el.scrollTop,
      isNearBottom: isNearBottomRef.current,
    });
  }, []);

  const captureReadingAnchor = useCallback((el: HTMLElement): ReadingAnchor => {
    const containerRect = el.getBoundingClientRect();
    const domNodes = el.querySelectorAll<HTMLElement>("[data-message-id]");
    const samples: Array<{ messageId: string; top: number; bottom: number; height: number }> = [];
    for (let i = 0; i < domNodes.length; i += 1) {
      const node = domNodes[i];
      const messageId = node.dataset.messageId;
      if (!messageId) continue;
      const rect = node.getBoundingClientRect();
      samples.push({
        messageId,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
      });
    }
    return computeReadingAnchorFromRects({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      isNearBottom: isNearBottomRef.current,
      containerTop: containerRect.top,
      containerHeight: containerRect.height,
      nodes: samples,
      fallbackAnchor: readingAnchorRef.current,
    });
  }, []);

  const restoreReadingAnchor = useCallback((el: HTMLElement) => {
    const anchor = readingAnchorRef.current;
    if (!anchor) return;
    const containerRect = el.getBoundingClientRect();
    let targetRect: { top: number; height: number } | null = null;
    if (!anchor.pinnedBottom) {
      const target = el.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(anchor.messageId)}"]`,
      );
      if (target) {
        const rect = target.getBoundingClientRect();
        targetRect = { top: rect.top, height: rect.height };
      }
    }
    const result = computeRestoredScrollTop({
      anchor,
      currentScrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      containerTop: containerRect.top,
      containerHeight: containerRect.height,
      targetRect,
      fallbackScrollTop: fallbackScrollTopRef.current,
    });
    if (result.nextScrollTop === null) return;
    if (Math.abs(el.scrollTop - result.nextScrollTop) >= 0.5) {
      el.scrollTop = result.nextScrollTop;
    }
    lastScrollTopRef.current = el.scrollTop;
    isNearBottomRef.current = result.isNearBottom;
  }, []);

  const handlePreviewImage = useCallback((url: string, name: string) => {
    setPreviewImage({ url, name });
  }, []);

  const handleTriggerLoadOlder = useCallback(() => {
    if (loadingOlder || autoLoadLockRef.current) return;
    autoLoadLockRef.current = true;
    const el = scrollContainerRef.current;
    if (el) {
      pendingPrependAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    }
    onLoadOlderSegment();
  }, [loadingOlder, onLoadOlderSegment]);

  // Release auto-load lock (and stale anchor if fetch returned 0 items or failed) once older fetch settles
  useEffect(() => {
    if (!loadingOlder) {
      autoLoadLockRef.current = false;
      pendingPrependAnchorRef.current = null;
    }
  }, [loadingOlder, messages.length]);

  // Preserve exact 1x scroll anchor when prepending older messages at the top
  // (assigning prevScrollTop + deltaH is idempotent even if browser scroll-anchoring runs)
  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current;
    if (!anchor) return;
    const el = scrollContainerRef.current;
    if (el) {
      const nextTop = computePrependScrollTop(anchor.scrollTop, anchor.scrollHeight, el.scrollHeight);
      if (nextTop !== null) {
        el.scrollTop = nextTop;
        lastScrollTopRef.current = el.scrollTop;
        readingAnchorRef.current = captureReadingAnchor(el);
        fallbackScrollTopRef.current = isNearBottomRef.current ? null : el.scrollTop;
        persistCurrentRoomScroll(el);
        pendingPrependAnchorRef.current = null;
      }
    }
  }, [messages.length, captureReadingAnchor, persistCurrentRoomScroll]);

  const lastScrollTopRef = useRef<number>(0);

  const scrollChaseRef = useRef<{
    active: boolean;
    rafId: number | null;
    virtualTop: number;
    lastWrittenTop: number;
    lastTs: number | null;
  }>({
    active: false,
    rafId: null,
    virtualTop: 0,
    lastWrittenTop: 0,
    lastTs: null,
  });

  const stopAutoChase = useCallback(() => {
    const chase = scrollChaseRef.current;
    if (chase.rafId !== null) {
      cancelAnimationFrame(chase.rafId);
      chase.rafId = null;
    }
    chase.active = false;
    chase.lastTs = null;
  }, []);

  const getActiveReplyHeadTop = useCallback((container: HTMLElement): number | null => {
    const anchoredId = turnFirstReplyAnchorIdRef.current;
    if (anchoredId) {
      const anchoredEl = container.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(anchoredId)}"]`,
      );
      if (anchoredEl) {
        return anchoredEl.getBoundingClientRect().top;
      }
    }
    const liveHeadEl = container.querySelector<HTMLElement>("[data-live-reply-head='true']");
    if (liveHeadEl) {
      return liveHeadEl.getBoundingClientRect().top;
    }
    return null;
  }, []);

  const scrollToMessageHead = useCallback(
    (messageId: string, smooth = false): boolean => {
      const el = scrollContainerRef.current;
      if (!el || !messageId) return false;
      const targetEl = el.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(messageId)}"]`,
      );
      if (!targetEl) return false;

      stopAutoChase();
      releaseRoomRestoreLock();
      const containerRect = el.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const { nextScrollTop, isNearBottom, clampedByBottom } = computeMessageHeadScrollTop({
        currentScrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        containerTop: containerRect.top,
        targetTop: targetRect.top,
        topGapPx: HEAD_ANCHOR_TOP_GAP_PX,
      });

      const useSmooth = smooth && shouldUseSmoothScroll(el.scrollTop, nextScrollTop, el.clientHeight);
      if (useSmooth) {
        el.scrollTo({ top: nextScrollTop, behavior: "smooth" });
      } else {
        el.scrollTop = nextScrollTop;
      }
      lastScrollTopRef.current = nextScrollTop;
      isNearBottomRef.current = isNearBottom;
      turnHeadCapActiveRef.current = !isNearBottom;
      readingAnchorRef.current =
        isNearBottom && clampedByBottom
          ? { pinnedBottom: true }
          : {
              pinnedBottom: false,
              messageId,
              mode: "top",
              viewportOffsetPx: HEAD_ANCHOR_TOP_GAP_PX,
              ratioInMessage: 0,
            };
      fallbackScrollTopRef.current = isNearBottom ? null : nextScrollTop;
      const dist = el.scrollHeight - nextScrollTop - el.clientHeight;
      wasAtBottomRef.current = dist <= 24;
      setShowScrollBottomBtn(!isNearBottom && dist > 200);
      persistCurrentRoomScroll(el);
      return true;
    },
    [stopAutoChase, releaseRoomRestoreLock, persistCurrentRoomScroll],
  );

  const startSmoothBottomChase = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (typeof document !== "undefined" && document.hidden) {
      stopAutoChase();
      const containerRect = el.getBoundingClientRect();
      const { targetScrollTop: target, hitHeadCap } = computeCappedChaseTarget({
        currentScrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        containerTop: containerRect.top,
        headElementTop: getActiveReplyHeadTop(el),
      });
      if (Math.abs(el.scrollTop - target) >= 1) {
        el.scrollTop = target;
      }
      lastScrollTopRef.current = el.scrollTop;
      turnHeadCapActiveRef.current = hitHeadCap;
      if (hitHeadCap && turnFirstReplyAnchorIdRef.current) {
        readingAnchorRef.current = {
          pinnedBottom: false,
          messageId: turnFirstReplyAnchorIdRef.current,
          mode: "top",
          viewportOffsetPx: HEAD_ANCHOR_TOP_GAP_PX,
          ratioInMessage: 0,
        };
      } else if (!hitHeadCap) {
        readingAnchorRef.current = { pinnedBottom: true };
      }
      return;
    }
    const chase = scrollChaseRef.current;
    if (!chase.active) {
      chase.active = true;
      chase.virtualTop = el.scrollTop;
      chase.lastWrittenTop = el.scrollTop;
      chase.lastTs = null;
    }
    if (chase.rafId !== null) return;

    const step = (now: number) => {
      const container = scrollContainerRef.current;
      if (
        !container ||
        (!isNearBottomRef.current && !turnHeadCapActiveRef.current) ||
        isResizeLockActiveRef.current ||
        pendingPrependAnchorRef.current !== null ||
        Boolean(highlightedMessageIdRef.current)
      ) {
        stopAutoChase();
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const { targetScrollTop: target, hitHeadCap } = computeCappedChaseTarget({
        currentScrollTop: container.scrollTop,
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
        containerTop: containerRect.top,
        headElementTop: getActiveReplyHeadTop(container),
      });
      turnHeadCapActiveRef.current = hitHeadCap;

      const prevTs = chase.lastTs;
      chase.lastTs = now;
      const dt = prevTs === null ? 1 / 60 : Math.min(0.05, Math.max(0.001, (now - prevTs) / 1000));

      if (container.scrollTop > chase.virtualTop + 2) {
        chase.virtualTop = container.scrollTop;
      }

      const diff = target - chase.virtualTop;
      if (diff <= 0.45) {
        chase.virtualTop = target;
        chase.lastWrittenTop = target;
        if (Math.abs(container.scrollTop - target) >= 0.4) {
          container.scrollTop = target;
        }
        lastScrollTopRef.current = container.scrollTop;
        chase.rafId = null;
        chase.active = false;
        chase.lastTs = null;
        const distToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (hitHeadCap) {
          isNearBottomRef.current = distToBottom < 90;
          if (turnFirstReplyAnchorIdRef.current) {
            readingAnchorRef.current = {
              pinnedBottom: false,
              messageId: turnFirstReplyAnchorIdRef.current,
              mode: "top",
              viewportOffsetPx: HEAD_ANCHOR_TOP_GAP_PX,
              ratioInMessage: 0,
            };
          }
          setShowScrollBottomBtn(distToBottom > 200);
        } else {
          isNearBottomRef.current = true;
          readingAnchorRef.current = { pinnedBottom: true };
          setShowScrollBottomBtn(false);
        }
        return;
      }

      const lambda = diff > 160 ? 16 : 11.5;
      const alpha = 1 - Math.exp(-lambda * dt);
      chase.virtualTop += diff * alpha;
      chase.lastWrittenTop = chase.virtualTop;
      container.scrollTop = chase.virtualTop;
      lastScrollTopRef.current = container.scrollTop;
      if (!hitHeadCap) {
        readingAnchorRef.current = { pinnedBottom: true };
      }

      chase.rafId = requestAnimationFrame(step);
    };

    chase.rafId = requestAnimationFrame(step);
  }, [stopAutoChase, getActiveReplyHeadTop]);

  const scrollToBottom = (smooth = false) => {
    stopAutoChase();
    releaseRoomRestoreLock();
    turnFirstReplyAnchorIdRef.current = null;
    turnHeadCapActiveRef.current = false;
    setPendingNewReplyAnchorId(null);
    const el = scrollContainerRef.current;
    if (!el) return;
    const maxBottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const useSmooth = smooth && shouldUseSmoothScroll(el.scrollTop, maxBottomTop, el.clientHeight);
    if (useSmooth) {
      const distBefore = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distBefore > 24) {
        wasAtBottomRef.current = false;
      }
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      const distBefore = el.scrollHeight - el.scrollTop - el.clientHeight;
      el.scrollTop = el.scrollHeight;
      wasAtBottomRef.current = true;
      if (distBefore > 24) {
        triggerBackToHeadIfEligible(el);
      }
    }
    lastScrollTopRef.current = el.scrollTop;
    isNearBottomRef.current = true;
    readingAnchorRef.current = { pinnedBottom: true };
    fallbackScrollTopRef.current = null;
    setShowScrollBottomBtn(false);
    persistCurrentRoomScroll(el);
  };

  const clearBackToHeadTimer = useCallback(() => {
    if (backToHeadHideTimerRef.current !== null) {
      window.clearTimeout(backToHeadHideTimerRef.current);
      backToHeadHideTimerRef.current = null;
    }
  }, []);

  const hideBackToHeadBtn = useCallback(() => {
    clearBackToHeadTimer();
    backToHeadHoveredRef.current = false;
    setShowBackToHeadBtn(false);
  }, [clearBackToHeadTimer]);

  const scheduleBackToHeadAutoHide = useCallback(() => {
    clearBackToHeadTimer();
    if (backToHeadHoveredRef.current) return;
    backToHeadHideTimerRef.current = window.setTimeout(() => {
      backToHeadHideTimerRef.current = null;
      setShowBackToHeadBtn(false);
    }, 4000);
  }, [clearBackToHeadTimer]);

  const getLatestReplyHeadTarget = useCallback(
    (container: HTMLElement): { el: HTMLElement; messageId: string | null } | null => {
      const liveHeadEl = container.querySelector<HTMLElement>("[data-live-reply-head='true']");
      if (liveHeadEl) {
        return { el: liveHeadEl, messageId: null };
      }
      const latestId = latestMessageHeadIdRef.current;
      if (!latestId) return null;
      const latestEl = container.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(latestId)}"]`,
      );
      return latestEl ? { el: latestEl, messageId: latestId } : null;
    },
    [],
  );

  const triggerBackToHeadIfEligible = useCallback(
    (container: HTMLElement) => {
      if (pendingNewReplyAnchorIdRef.current) return;
      const target = getLatestReplyHeadTarget(container);
      if (!target) {
        hideBackToHeadBtn();
        return;
      }
      const distanceToBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      const containerRect = container.getBoundingClientRect();
      const targetRect = target.el.getBoundingClientRect();
      if (
        shouldShowBackToLatestHeadButton({
          distanceToBottom,
          latestHeadTop: targetRect.top,
          containerTop: containerRect.top,
          topGapPx: HEAD_ANCHOR_TOP_GAP_PX,
        })
      ) {
        setShowBackToHeadBtn(true);
        scheduleBackToHeadAutoHide();
      } else {
        hideBackToHeadBtn();
      }
    },
    [getLatestReplyHeadTarget, hideBackToHeadBtn, scheduleBackToHeadAutoHide],
  );

  const scrollToLatestReplyHead = useCallback(
    (smooth = true): boolean => {
      const el = scrollContainerRef.current;
      if (!el) return false;
      const target = getLatestReplyHeadTarget(el);
      if (!target) return false;
      hideBackToHeadBtn();
      if (target.messageId) {
        return scrollToMessageHead(target.messageId, smooth);
      }
      // Live streaming reply head (not yet persisted to messages[])
      stopAutoChase();
      releaseRoomRestoreLock();
      const containerRect = el.getBoundingClientRect();
      const targetRect = target.el.getBoundingClientRect();
      const { nextScrollTop, isNearBottom } = computeMessageHeadScrollTop({
        currentScrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        containerTop: containerRect.top,
        targetTop: targetRect.top,
        topGapPx: HEAD_ANCHOR_TOP_GAP_PX,
      });
      const useSmooth = smooth && shouldUseSmoothScroll(el.scrollTop, nextScrollTop, el.clientHeight);
      if (useSmooth) {
        el.scrollTo({ top: nextScrollTop, behavior: "smooth" });
      } else {
        el.scrollTop = nextScrollTop;
      }
      lastScrollTopRef.current = nextScrollTop;
      isNearBottomRef.current = isNearBottom;
      turnHeadCapActiveRef.current = !isNearBottom;
      fallbackScrollTopRef.current = isNearBottom ? null : nextScrollTop;
      const dist = el.scrollHeight - nextScrollTop - el.clientHeight;
      setShowScrollBottomBtn(!isNearBottom && dist > 200);
      return true;
    },
    [getLatestReplyHeadTarget, hideBackToHeadBtn, scrollToMessageHead, stopAutoChase, releaseRoomRestoreLock],
  );

  const handleFloatingDownClick = () => {
    const unreadTargetId = pendingNewReplyAnchorIdRef.current;
    if (unreadTargetId) {
      setPendingNewReplyAnchorId(null);
      hideBackToHeadBtn();
      if (scrollToMessageHead(unreadTargetId, true)) {
        return;
      }
    }
    if (!showScrollBottomBtn && showBackToHeadBtn) {
      scrollToLatestReplyHead(true);
      return;
    }
    // Unified smart-down: when scrolled above the latest message's avatar top,
    // first jump to the start (avatar top) of the latest message; once already at/past
    // its head, jump all the way to the bottom.
    const el = scrollContainerRef.current;
    if (el) {
      const target = getLatestReplyHeadTarget(el);
      const containerRect = el.getBoundingClientRect();
      const decision = computeSmartDownTarget({
        currentScrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        containerTop: containerRect.top,
        targetHeadTop: target ? target.el.getBoundingClientRect().top : null,
        topGapPx: HEAD_ANCHOR_TOP_GAP_PX,
      });
      if (decision.action === "head" && scrollToLatestReplyHead(true)) {
        return;
      }
    }
    scrollToBottom(true);
  };

  // Reset per-room settle gate whenever switching rooms (and snapshot outgoing anchor only if unmounting same room)
  useLayoutEffect(() => {
    stopAutoChase();
    releaseRoomRestoreLock();
    pendingPrependAnchorRef.current = null;
    initialScrollSettledRef.current = false;
    settledForRoomIdRef.current = null;
    autoLoadLockRef.current = false;
    isResizeLockActiveRef.current = false;
    isNearBottomRef.current = true;
    readingAnchorRef.current = { pinnedBottom: true };
    fallbackScrollTopRef.current = null;
    lastScrollTopRef.current = 0;
    wasContainerCollapsedRef.current = false;
    turnFirstReplyAnchorIdRef.current = null;
    turnHeadCapActiveRef.current = false;
    setPendingNewReplyAnchorId(null);
    prevSeenMessagesRef.current = { roomId: room.id, ids: new Set(), initialized: false };
    if (resizeLockTimerRef.current !== null) {
      window.clearTimeout(resizeLockTimerRef.current);
      resizeLockTimerRef.current = null;
    }
    setShowScrollBottomBtn(false);
    hideBackToHeadBtn();
    wasAtBottomRef.current = true;

    const activeRoomId = room.id;
    const wasHistorical = isViewingHistoricalSegment;
    return () => {
      const el = scrollContainerRef.current;
      if (
        el &&
        shouldPersistRoomScrollCleanup({
          cleanupRoomId: activeRoomId,
          currentRoomId: roomIdRef.current,
          settledForRoomId: settledForRoomIdRef.current,
          messagesReady: messagesReadyRef.current,
          wasViewingHistoricalSegment: wasHistorical,
          isViewingHistoricalSegment: isViewingHistoricalSegmentRef.current,
          hasHighlightedMessage: Boolean(highlightedMessageIdRef.current),
        })
      ) {
        const anchor = isNearBottomRef.current ? ({ pinnedBottom: true } as const) : captureReadingAnchor(el);
        roomScrollStore.save(activeRoomId, {
          anchor,
          scrollTop: el.scrollTop,
          isNearBottom: isNearBottomRef.current,
        });
      }
    };
  }, [room.id, isViewingHistoricalSegment, captureReadingAnchor, stopAutoChase, releaseRoomRestoreLock]);

  // Pre-paint synchronous restoration of each room's remembered reading anchor once its messages are ready.
  // First visit (or previously pinned at bottom) lands cleanly at latest bottom; previously scrolled rooms
  // restore to their exact message anchor with zero cross-room drift.
  useLayoutEffect(() => {
    if (!messagesReady || !isVisible || settledForRoomIdRef.current === room.id) return;
    const el = scrollContainerRef.current;
    if (!el) return;

    const applySavedAnchor = () => {
      const container = scrollContainerRef.current;
      if (!container) return;
      if (isViewingHistoricalSegment || highlightedMessageIdRef.current) {
        readingAnchorRef.current = captureReadingAnchor(container);
        lastScrollTopRef.current = container.scrollTop;
        const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
        isNearBottomRef.current = dist < 90;
        setShowScrollBottomBtn(!isNearBottomRef.current && dist > 200);
        return;
      }

      const hasUnreadEntry = isUnreadEntrySignalReady({
        signal: unreadEntrySignal,
        roomId: room.id,
        roomFreshVersion: messagesFreshVersion,
      });
      if (hasUnreadEntry && unreadEntrySignal) {
        const targetId = findFirstUnreadAssistantMessageId(messages, unreadEntrySignal.afterMessageId);
        if (targetId && scrollToMessageHead(targetId, false)) {
          onConsumeUnreadEntry?.(room.id);
          return;
        }
      }

      const saved = roomScrollStore.get(room.id);
      if (!saved || saved.anchor.pinnedBottom) {
        readingAnchorRef.current = { pinnedBottom: true };
        fallbackScrollTopRef.current = null;
        isNearBottomRef.current = true;
        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
        container.scrollTop = maxTop;
        lastScrollTopRef.current = container.scrollTop;
        setShowScrollBottomBtn(false);
      } else {
        readingAnchorRef.current = saved.anchor;
        fallbackScrollTopRef.current = saved.scrollTop;
        isNearBottomRef.current = false;
        restoreReadingAnchor(container);
        const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
        setShowScrollBottomBtn(!isNearBottomRef.current && dist > 200);
      }
    };

    applySavedAnchor();
    lastContainerSizeRef.current = {
      w: el.clientWidth,
      h: el.clientHeight,
    };
    settledForRoomIdRef.current = room.id;
    initialScrollSettledRef.current = true;
    persistCurrentRoomScroll(el);

    // Brief post-restore stability lock absorbs async image/markdown/collapsible height settling without drifting
    // (immediately released on any user wheel / touch / scrollbar interaction).
    isRoomRestoreLockActiveRef.current = true;
    if (roomRestoreLockTimerRef.current !== null) {
      window.clearTimeout(roomRestoreLockTimerRef.current);
    }
    roomRestoreLockTimerRef.current = window.setTimeout(() => {
      isRoomRestoreLockActiveRef.current = false;
      roomRestoreLockTimerRef.current = null;
    }, 450);

    const raf = requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      if (
        !container ||
        !isRoomRestoreLockActiveRef.current ||
        settledForRoomIdRef.current !== room.id ||
        isViewingHistoricalSegmentRef.current ||
        highlightedMessageIdRef.current
      ) {
        return;
      }
      restoreReadingAnchor(container);
      persistCurrentRoomScroll(container);
      const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
      setShowScrollBottomBtn(!isNearBottomRef.current && dist > 200);
    });

    return () => {
      cancelAnimationFrame(raf);
    };
  }, [
    room.id,
    messagesReady,
    isVisible,
    messages.length,
    isViewingHistoricalSegment,
    captureReadingAnchor,
    restoreReadingAnchor,
    persistCurrentRoomScroll,
    scrollToMessageHead,
    unreadEntrySignal,
    messagesFreshVersion,
    onConsumeUnreadEntry,
    messages,
  ]);

  // Apply unread-entry head anchor when entering an unread room ONLY after fresh server messages
  // have landed (never prematurely consumed while rendering stale in-memory cache).
  useLayoutEffect(() => {
    if (
      !isUnreadEntrySignalReady({
        signal: unreadEntrySignal,
        roomId: room.id,
        roomFreshVersion: messagesFreshVersion,
      }) ||
      !unreadEntrySignal ||
      !messagesReady ||
      !isVisible ||
      isViewingHistoricalSegment ||
      highlightedMessageIdRef.current
    ) {
      return;
    }
    const targetId = findFirstUnreadAssistantMessageId(messages, unreadEntrySignal.afterMessageId);
    if (!targetId) {
      onConsumeUnreadEntry?.(room.id);
      return;
    }
    if (scrollToMessageHead(targetId, false)) {
      turnFirstReplyAnchorIdRef.current = targetId;
      setPendingNewReplyAnchorId(null);
      onConsumeUnreadEntry?.(room.id);
      isRoomRestoreLockActiveRef.current = true;
      if (roomRestoreLockTimerRef.current !== null) {
        window.clearTimeout(roomRestoreLockTimerRef.current);
      }
      roomRestoreLockTimerRef.current = window.setTimeout(() => {
        isRoomRestoreLockActiveRef.current = false;
        roomRestoreLockTimerRef.current = null;
      }, 450);
    }
  }, [
    unreadEntrySignal,
    messagesFreshVersion,
    room.id,
    messages,
    messagesReady,
    isVisible,
    isViewingHistoricalSegment,
    scrollToMessageHead,
    onConsumeUnreadEntry,
  ]);

  // Synchronously detect newly appended messages BEFORE the smooth-chase useLayoutEffect runs:
  // - New user turn: reset previous turn's head-anchor cap so the upcoming reply anchors cleanly.
  // - New assistant reply while watching live / head-capped: bind `turnFirstReplyAnchorIdRef`
  //   synchronously before paint so streaming-to-persisted handoff and non-streaming long replies
  //   never slip past the avatar top and slam to the bottom.
  // - New assistant reply while reading older history above: light up the green ↓ button.
  useLayoutEffect(() => {
    if (!messagesReady || isViewingHistoricalSegment) return;
    const prev = prevSeenMessagesRef.current;
    if (!prev.initialized || prev.roomId !== room.id) {
      prevSeenMessagesRef.current = {
        roomId: room.id,
        ids: new Set(messages.map((m) => m.id)),
        initialized: true,
      };
      return;
    }

    const nextIds = new Set(messages.map((m) => m.id));
    // Ignore top prepends (loading older history)
    if (pendingPrependAnchorRef.current === null && messages.length > 0) {
      let lastKnownIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (prev.ids.has(messages[i].id)) {
          lastKnownIdx = i;
          break;
        }
      }
      let hasNewUserMessage = false;
      const newAssistants: ChatMessage[] = [];
      for (let i = lastKnownIdx + 1; i < messages.length; i += 1) {
        const m = messages[i];
        if (!prev.ids.has(m.id)) {
          if (m.role === "user") {
            hasNewUserMessage = true;
          } else if (m.role === "assistant") {
            newAssistants.push(m);
          }
        }
      }

      if (hasNewUserMessage) {
        turnFirstReplyAnchorIdRef.current = null;
        turnHeadCapActiveRef.current = false;
      }

      if (newAssistants.length > 0) {
        const firstNewAssistant = newAssistants[0];
        if (isNearBottomRef.current || turnHeadCapActiveRef.current) {
          if (!turnFirstReplyAnchorIdRef.current || hasNewUserMessage) {
            turnFirstReplyAnchorIdRef.current = firstNewAssistant.id;
          }
          if (turnHeadCapActiveRef.current) {
            const anchorId = turnFirstReplyAnchorIdRef.current;
            readingAnchorRef.current = {
              pinnedBottom: false,
              messageId: anchorId,
              mode: "top",
              viewportOffsetPx: HEAD_ANCHOR_TOP_GAP_PX,
              ratioInMessage: 0,
            };
          }
        } else if (!pendingNewReplyAnchorIdRef.current) {
          // User manually scrolled up reading older messages: check if new reply is below viewport
          const container = scrollContainerRef.current;
          let isBelowViewport = true;
          if (container) {
            const targetEl = container.querySelector<HTMLElement>(
              `[data-message-id="${CSS.escape(firstNewAssistant.id)}"]`,
            );
            if (targetEl) {
              const containerRect = container.getBoundingClientRect();
              const targetRect = targetEl.getBoundingClientRect();
              isBelowViewport = targetRect.top > containerRect.bottom - 36;
            }
          }
          if (isBelowViewport) {
            setPendingNewReplyAnchorId(firstNewAssistant.id);
          }
        }
      }
    }

    prevSeenMessagesRef.current = {
      roomId: room.id,
      ids: nextIds,
      initialized: true,
    };
  }, [messages, messagesReady, room.id, isViewingHistoricalSegment]);

  const triggerResizeAnchorLock = useCallback(() => {
    const container = scrollContainerRef.current;
    if (
      !container ||
      !messagesReadyRef.current ||
      settledForRoomIdRef.current !== roomIdRef.current ||
      pendingPrependAnchorRef.current !== null
    ) {
      return;
    }
    if (container.clientWidth < 120 || container.clientHeight < 60) return;

    isResizeLockActiveRef.current = true;
    if (resizeLockTimerRef.current !== null) {
      window.clearTimeout(resizeLockTimerRef.current);
    }
    resizeLockTimerRef.current = window.setTimeout(() => {
      isResizeLockActiveRef.current = false;
      resizeLockTimerRef.current = null;
    }, 300);

    restoreReadingAnchor(container);
  }, [restoreReadingAnchor]);

  // Restore exact reading anchor when returning from hidden rail (`display: none` resets scrollTop to 0)
  const prevVisiblePropRef = useRef<boolean>(isVisible);
  useLayoutEffect(() => {
    const wasVisible = prevVisiblePropRef.current;
    prevVisiblePropRef.current = isVisible;
    if (!wasVisible && isVisible && settledForRoomIdRef.current === room.id && messagesReady) {
      triggerResizeAnchorLock();
      const raf = requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (!container || settledForRoomIdRef.current !== room.id) return;
        restoreReadingAnchor(container);
      });
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [isVisible, room.id, messagesReady, triggerResizeAnchorLock, restoreReadingAnchor]);

  // Pre-paint synchronous reading-anchor lock whenever center column width changes
  // (left/right pane toggle, ResizableDivider drag, or window resize) -> zero 1-frame jump!
  const prevLayoutWidthPropRef = useRef<number | undefined>(layoutWidthPx);
  useLayoutEffect(() => {
    const prev = prevLayoutWidthPropRef.current;
    prevLayoutWidthPropRef.current = layoutWidthPx;
    if (prev === undefined || layoutWidthPx === undefined || Math.abs(layoutWidthPx - prev) < 1) {
      return;
    }
    triggerResizeAnchorLock();
  }, [layoutWidthPx, triggerResizeAnchorLock]);

  // Viewport Reading-Anchor Lock: keep the exact message & reading position visually pinned
  // when left/right panes toggle open/closed, dividers are dragged, or the window resizes.
  useEffect(() => {
    const container = scrollContainerRef.current;
    const content = scrollContentRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;

    lastContainerSizeRef.current = {
      w: container.clientWidth,
      h: container.clientHeight,
    };

    let pendingRaf: number | null = null;
    const releaseResizeLock = () => {
      isResizeLockActiveRef.current = false;
      if (resizeLockTimerRef.current !== null) {
        window.clearTimeout(resizeLockTimerRef.current);
        resizeLockTimerRef.current = null;
      }
    };

    const scheduleAnchorRestore = () => {
      if (!initialScrollSettledRef.current || pendingPrependAnchorRef.current !== null) return;
      if (container.clientWidth < 120 || container.clientHeight < 60) return;

      triggerResizeAnchorLock();
      if (pendingRaf !== null) cancelAnimationFrame(pendingRaf);
      pendingRaf = requestAnimationFrame(() => {
        pendingRaf = null;
        if (isResizeLockActiveRef.current) {
          restoreReadingAnchor(container);
        }
      });
    };

    const containerRo = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      // Record temporary collapse (e.g. display:none rail switch or right pane fullscreen)
      // so returning to normal size restores the reading anchor even if w/h match lastContainerSizeRef.
      if (w < 120 || h < 60) {
        wasContainerCollapsedRef.current = true;
        return;
      }
      const prev = lastContainerSizeRef.current;
      const restoredFromCollapse = wasContainerCollapsedRef.current;
      wasContainerCollapsedRef.current = false;
      const changed = restoredFromCollapse || Math.abs(w - prev.w) >= 1 || Math.abs(h - prev.h) >= 1;
      lastContainerSizeRef.current = { w, h };
      if (!changed) return;
      scheduleAnchorRestore();
    });
    containerRo.observe(container);

    // Also re-lock on resize / initial room restore, OR smoothly chase bottom when live content grows while pinned near bottom
    let contentRo: ResizeObserver | null = null;
    if (content) {
      contentRo = new ResizeObserver(() => {
        if (pendingPrependAnchorRef.current !== null) return;
        if (!messagesReadyRef.current || settledForRoomIdRef.current !== roomIdRef.current) return;
        if (isResizeLockActiveRef.current || isRoomRestoreLockActiveRef.current) {
          restoreReadingAnchor(container);
          persistCurrentRoomScroll(container);
          return;
        }
        if (
          initialScrollSettledRef.current &&
          (isNearBottomRef.current || turnHeadCapActiveRef.current) &&
          !isViewingHistoricalSegment &&
          !highlightedMessageIdRef.current
        ) {
          startSmoothBottomChase();
        }
      });
      contentRo.observe(content);
    }

    // Re-lock reading anchor when async <img> elements inside messages finish decoding
    const onContentMediaLoad = (ev: Event) => {
      const target = ev.target;
      if (!(target instanceof HTMLImageElement)) return;
      if (
        !messagesReadyRef.current ||
        settledForRoomIdRef.current !== roomIdRef.current ||
        pendingPrependAnchorRef.current !== null ||
        isViewingHistoricalSegmentRef.current ||
        highlightedMessageIdRef.current ||
        scrollChaseRef.current.active
      ) {
        return;
      }
      if (!isNearBottomRef.current) {
        restoreReadingAnchor(container);
        persistCurrentRoomScroll(container);
      }
    };
    content?.addEventListener("load", onContentMediaLoad, true);

    // Deliberate user scroll releases resize/restore lock and immediately yields auto-chase when scrolling up
    const onWheelIntent = (e: WheelEvent) => {
      if (isResizeLockActiveRef.current) {
        releaseResizeLock();
      }
      if (isRoomRestoreLockActiveRef.current) {
        releaseRoomRestoreLock();
      }
      if (shouldStopAutoChaseOnWheel(e.deltaY)) {
        stopAutoChase();
        turnHeadCapActiveRef.current = false;
        if (container.scrollHeight > container.clientHeight + 20) {
          isNearBottomRef.current = false;
          readingAnchorRef.current = captureReadingAnchor(container);
          persistCurrentRoomScroll(container);
        }
      } else if (e.deltaY > 0) {
        const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (dist <= 24) {
          wasAtBottomRef.current = true;
          triggerBackToHeadIfEligible(container);
        }
      }
    };
    const onTouchIntent = () => {
      if (isResizeLockActiveRef.current) {
        releaseResizeLock();
      }
      if (isRoomRestoreLockActiveRef.current) {
        releaseRoomRestoreLock();
      }
      stopAutoChase();
    };
    const onPointerDownIntent = (e: PointerEvent) => {
      if (e.target === container) {
        if (isResizeLockActiveRef.current) {
          releaseResizeLock();
        }
        if (isRoomRestoreLockActiveRef.current) {
          releaseRoomRestoreLock();
        }
        stopAutoChase();
      }
    };
    container.addEventListener("wheel", onWheelIntent, { passive: true });
    container.addEventListener("touchstart", onTouchIntent, { passive: true });
    container.addEventListener("pointerdown", onPointerDownIntent, { passive: true });

    return () => {
      containerRo.disconnect();
      contentRo?.disconnect();
      content?.removeEventListener("load", onContentMediaLoad, true);
      container.removeEventListener("wheel", onWheelIntent);
      container.removeEventListener("touchstart", onTouchIntent);
      container.removeEventListener("pointerdown", onPointerDownIntent);
      if (pendingRaf !== null) cancelAnimationFrame(pendingRaf);
      releaseResizeLock();
      stopAutoChase();
      clearBackToHeadTimer();
    };
  }, [
    room.id,
    isViewingHistoricalSegment,
    captureReadingAnchor,
    restoreReadingAnchor,
    releaseRoomRestoreLock,
    persistCurrentRoomScroll,
    triggerResizeAnchorLock,
    startSmoothBottomChase,
    stopAutoChase,
    triggerBackToHeadIfEligible,
    clearBackToHeadTimer,
  ]);

  // Smart damped stick-to-bottom: smoothly eases upward when content grows near bottom
  useLayoutEffect(() => {
    if (
      !initialScrollSettledRef.current ||
      !messagesReady ||
      isViewingHistoricalSegment ||
      pendingPrependAnchorRef.current !== null ||
      Boolean(highlightedMessageIdRef.current) ||
      isResizeLockActiveRef.current ||
      isRoomRestoreLockActiveRef.current
    ) {
      return;
    }
    if (isNearBottomRef.current || turnHeadCapActiveRef.current) {
      startSmoothBottomChase();
    }
  }, [
    messages.length,
    messagesReady,
    sending,
    streamingSteps.length,
    streamingText,
    liveReview?.members.map((m) => m.text.length).join(","),
    isViewingHistoricalSegment,
    startSmoothBottomChase,
  ]);

  // Scroll smoothly to a search-targeted message when highlightedMessageId is present in current feed
  useEffect(() => {
    if (!highlightedMessageId) return;
    const exists = messages.some((m) => m.id === highlightedMessageId);
    if (!exists) return;
    const raf = requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      const target = container?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(highlightedMessageId)}"]`,
      );
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        isNearBottomRef.current = false;
        readingAnchorRef.current = {
          pinnedBottom: false,
          messageId: highlightedMessageId,
          mode: "ratio",
          viewportOffsetPx: Math.round((container?.clientHeight || 400) * 0.5),
          ratioInMessage: 0.5,
        };
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [highlightedMessageId, messages]);

  const { language, fontScale, t } = useAppPreferences();
  const headerWaitingCountdown =
    showWaitingScheduleCapsule && activeBackgroundOrWait?.nextRunAtMs !== undefined
      ? formatCountdownCapsule(
          activeBackgroundOrWait.nextRunAtMs,
          headerCountdownNowMs,
          language === "en",
        )
      : "";
  const headerElapsedStopwatch =
    showWaitingScheduleCapsule && activeBackgroundOrWait?.startedAtMs !== undefined
      ? formatElapsedStopwatch(activeBackgroundOrWait.startedAtMs, headerCountdownNowMs)
      : "";
  const prevFontScaleRef = useRef<number>(fontScale);
  useLayoutEffect(() => {
    if (Math.abs(prevFontScaleRef.current - fontScale) < 0.001) return;
    prevFontScaleRef.current = fontScale;
    triggerResizeAnchorLock();
  }, [fontScale, triggerResizeAnchorLock]);
  const canLoadOlder = Boolean(hasMoreOlder || oldestPrevSegId);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    // Ignore synthetic scroll events triggered while locking reading anchor during pane resize or room restore
    if (isResizeLockActiveRef.current || isRoomRestoreLockActiveRef.current) return;
    if (!messagesReadyRef.current || settledForRoomIdRef.current !== roomIdRef.current) return;
    if (!initialScrollSettledRef.current) {
      initialScrollSettledRef.current = true;
    }

    const chase = scrollChaseRef.current;
    if (chase.active) {
      if (shouldStopAutoChaseOnScroll(el.scrollTop, chase.lastWrittenTop)) {
        stopAutoChase();
      } else {
        lastScrollTopRef.current = el.scrollTop;
        isNearBottomRef.current = true;
        readingAnchorRef.current = { pinnedBottom: true };
        setShowScrollBottomBtn(false);
        persistCurrentRoomScroll(el);
        return;
      }
    }

    const prevScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    const scrolledUp = el.scrollTop < prevScrollTop - 1;
    if (scrolledUp) {
      turnHeadCapActiveRef.current = false;
    }
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = scrolledUp ? distance <= 8 : distance < 90;
    isNearBottomRef.current = near;
    if (near) {
      turnHeadCapActiveRef.current = false;
      if (pendingNewReplyAnchorIdRef.current) {
        setPendingNewReplyAnchorId(null);
      }
    } else if (pendingNewReplyAnchorIdRef.current) {
      const targetEl = el.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(pendingNewReplyAnchorIdRef.current)}"]`,
      );
      if (targetEl) {
        const containerRect = el.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        if (targetRect.top <= containerRect.bottom - 36) {
          setPendingNewReplyAnchorId(null);
        }
      }
    }
    readingAnchorRef.current = captureReadingAnchor(el);
    fallbackScrollTopRef.current = near ? null : el.scrollTop;
    setShowScrollBottomBtn(!near && distance > 200);
    const atBottom = distance <= 24;
    if (!atBottom) {
      wasAtBottomRef.current = false;
      hideBackToHeadBtn();
    } else if (!wasAtBottomRef.current && !scrolledUp) {
      wasAtBottomRef.current = true;
      triggerBackToHeadIfEligible(el);
    }
    persistCurrentRoomScroll(el);

    // Seamless WeChat-style auto-load when user scrolls near the very top
    if (
      initialScrollSettledRef.current &&
      canLoadOlder &&
      !loadingOlder &&
      !autoLoadLockRef.current &&
      el.scrollHeight > el.clientHeight + 24 &&
      el.scrollTop <= 80
    ) {
      handleTriggerLoadOlder();
    }
  };

  const handleComposerSend = useCallback(() => {
    releaseRoomRestoreLock();
    turnFirstReplyAnchorIdRef.current = null;
    turnHeadCapActiveRef.current = false;
    setPendingNewReplyAnchorId(null);
    isNearBottomRef.current = true;
    readingAnchorRef.current = { pinnedBottom: true };
    fallbackScrollTopRef.current = null;
    roomScrollStore.save(room.id, {
      anchor: { pinnedBottom: true },
      scrollTop: scrollContainerRef.current?.scrollTop ?? 0,
      isNearBottom: true,
    });
    setShowScrollBottomBtn(false);
    hideBackToHeadBtn();
    wasAtBottomRef.current = true;
    onSend();
  }, [room.id, onSend, releaseRoomRestoreLock, hideBackToHeadBtn]);

  const handleBackToLatestWithReset = useCallback(() => {
    roomScrollStore.save(room.id, {
      anchor: { pinnedBottom: true },
      scrollTop: 0,
      isNearBottom: true,
    });
    onBackToLatestSegment();
  }, [room.id, onBackToLatestSegment]);

  return (
    <div
      data-active-chat-room={isVisible ? room.id : undefined}
      onPointerDownCapture={() => onAcknowledgeUnread?.(room.id)}
      className="relative flex h-full w-full min-w-0 flex-col overflow-hidden bg-white"
    >
      {/* Clean 52px Floating Card Header (aligned with Sidebar & RightPaneHost) */}
      <header
        onMouseDown={handleFramelessTopbarMouseDown}
        className="flex h-[52px] w-full min-w-0 shrink-0 select-none items-center justify-between gap-2 border-b border-slate-100 bg-white pl-3 pr-2.5 md:pl-5 md:pr-3"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={onToggleMobileSidebar}
            title={t("chat.openMobileSidebar")}
            className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 md:hidden"
          >
            <Menu className="h-4 w-4" />
            {mobileAlertTone === "attention" ? (
              <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-orange-500" />
            ) : mobileAlertTone === "typing" ? (
              <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-emerald-500" />
            ) : null}
          </button>

          {leftSidebarCollapsed && onExpandLeftSidebar && (
            <button
              type="button"
              onClick={onExpandLeftSidebar}
              title={t("chat.openLeftSidebar")}
              aria-label={t("chat.openLeftSidebar")}
              className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 md:flex"
            >
              <PanelLeft className="h-[15px] w-[15px]" />
            </button>
          )}

          {returnToGroup && onReturnToGroup && (
            <button
              type="button"
              onClick={() => onReturnToGroup(returnToGroup.id)}
              title={
                language === "en"
                  ? `Back to group: ${returnToGroup.name}`
                  : `返回群聊：${returnToGroup.name}`
              }
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-slate-100/90 px-2 text-[11.5px] font-medium text-slate-600 transition hover:bg-slate-200/80 hover:text-slate-900"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>{language === "en" ? "Back to group" : "返回群聊"}</span>
            </button>
          )}

          <div className="group/roomtitle flex min-w-0 items-center gap-1">
            <h1
              data-no-drag="true"
              title={room.name}
              className="min-w-0 cursor-text select-text truncate text-[14.5px] font-semibold tracking-tight text-slate-900"
            >
              {room.name}
            </h1>
            {isGroup && (
              <button
                type="button"
                data-no-drag="true"
                onClick={() => (onOpenRenameSheet ? onOpenRenameSheet() : onOpenInfoSheet())}
                title={language === "en" ? "Chat details & rename" : "打开聊天详情与修改名称"}
                className="shrink-0 rounded px-0.5 text-xs font-normal text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
              >
                ({room.personas.length})
              </button>
            )}
            <button
              type="button"
              data-no-drag="true"
              onClick={() => (onOpenRenameSheet ? onOpenRenameSheet() : onOpenInfoSheet())}
              title={language === "en" ? "Edit name & chat details" : "修改名称与聊天设置"}
              aria-label={language === "en" ? "Edit name & chat details" : "修改名称与聊天设置"}
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition ${
                chatInfoOpen
                  ? "bg-slate-100 text-slate-700"
                  : "text-slate-400/80 hover:bg-slate-100 hover:text-slate-700"
              }`}
            >
              <Pencil className="h-3.5 w-3.5" strokeWidth={1.9} />
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5" data-no-drag="true">
          {onTogglePreventSleep && (
            <button
              type="button"
              role="switch"
              aria-checked={preventSleepEnabled}
              aria-label={isPreventSleepLive ? t("chat.preventSleepActive") : t("chat.preventSleep")}
              title={
                isPreventSleepLive
                  ? t("chat.preventSleepTipActive")
                  : preventSleepEnabled
                    ? t("chat.preventSleepTipIdle")
                    : t("chat.preventSleepTipOff")
              }
              data-no-drag="true"
              onClick={() => void onTogglePreventSleep(room.id, !preventSleepEnabled)}
              className={`group inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2 text-[11.5px] font-medium transition ${
                isPreventSleepLive
                  ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80 hover:bg-emerald-100/70"
                  : preventSleepEnabled
                    ? "bg-blue-50 text-blue-700 ring-1 ring-blue-200 hover:bg-blue-100"
                    : "text-slate-500 hover:bg-slate-100 hover:text-slate-700"
              }`}
            >
              <Coffee
                className={`h-3.5 w-3.5 shrink-0 ${
                  isPreventSleepLive
                    ? "animate-pulse text-emerald-600"
                    : preventSleepEnabled
                      ? "text-blue-600"
                      : "text-slate-400 group-hover:text-slate-600"
                }`}
                strokeWidth={2}
              />
              <span className="hidden whitespace-nowrap sm:inline">
                {isPreventSleepLive ? t("chat.preventSleepActive") : t("chat.preventSleep")}
              </span>
              <span
                aria-hidden="true"
                className={`relative inline-flex h-[16px] w-[28px] shrink-0 items-center rounded-full transition-colors ${
                  isPreventSleepLive
                    ? "bg-emerald-500"
                    : preventSleepEnabled
                      ? "bg-blue-500"
                      : "bg-slate-200/95 ring-1 ring-inset ring-slate-300/70"
                }`}
              >
                <span
                  className={`inline-block h-[12px] w-[12px] rounded-full bg-white shadow-sm transition-transform ${
                    preventSleepEnabled ? "translate-x-[14px]" : "translate-x-[2px]"
                  }`}
                />
              </span>
            </button>
          )}

          {!artifactDrawerOpen && onToggleArtifactDrawer && (
            <button
              type="button"
              onClick={onToggleArtifactDrawer}
              title={t("chat.openRightPane")}
              aria-label={t("chat.openRightPane")}
              aria-pressed={false}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
            >
              <PanelRight className="h-[15px] w-[15px]" />
            </button>
          )}
        </div>
      </header>

      {/* Historical Segment Bookmark Banner (only shown when inspecting an older segment) */}
      {isViewingHistoricalSegment && (
        <div className="flex w-full min-w-0 shrink-0 items-center justify-between gap-2 border-b border-blue-200/80 bg-blue-50/90 px-4 py-2 text-xs text-blue-800">
          <div className="flex min-w-0 items-center gap-2">
            <Bookmark className="h-3.5 w-3.5 shrink-0 text-blue-600" />
            <span className="truncate">
              {language === "en" ? "History" : "历史记录"}
              {viewingSegmentTopic ? `「${viewingSegmentTopic}」` : ""}
              <span className="ml-1 font-mono text-[11px] text-blue-600">
                ({viewingSegmentId})
              </span>
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {nextSegId && (
              <button
                type="button"
                onClick={onLoadNextSegment}
                className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-blue-700 ring-1 ring-blue-200 hover:bg-blue-100/50"
              >
                <span>{language === "en" ? "Next" : "下一段"}</span>
                <ArrowRight className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              onClick={handleBackToLatestWithReset}
              className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-700"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{language === "en" ? "Latest" : "回到最新"}</span>
            </button>
          </div>
        </div>
      )}

      {/* Message Stream */}
      <section
        ref={scrollContainerRef}
        onScroll={handleScroll}
        style={{ overflowAnchor: "none" }}
        className="w-full min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 pt-5 pb-12 sm:px-6 lg:px-8"
      >
        <div
          ref={scrollContentRef}
          className="mx-auto flex min-h-[calc(100%+1px)] w-full min-w-0 flex-col gap-4"
        >
          {canLoadOlder && (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={loadingOlder}
                onClick={handleTriggerLoadOlder}
                className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 py-1 text-xs text-slate-600 shadow-2xs transition hover:border-slate-300 hover:text-slate-900 disabled:opacity-50"
              >
                {loadingOlder ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Layers className="h-3.5 w-3.5" />
                )}
                <span>{loadingOlder ? t("chat.loadingOlder") : t("chat.loadOlder")}</span>
              </button>
            </div>
          )}

          {messagesReady && messages.length === 0 && !sending && !liveReview && (
            <div className="py-16 text-center text-xs leading-relaxed text-slate-400">
              {isGroup
                ? t("chat.emptyGroup")
                : `${t("chat.emptyDirectPrefix")} ${room.name}${t("chat.emptyDirectSuffix") ? ` ${t("chat.emptyDirectSuffix")}` : ""}`}
            </div>
          )}

          <ChatMessageList
            messages={messages}
            room={room}
            isGroup={isGroup}
            activePersona={activePersona}
            personaMap={personaMap}
            isViewingHistoricalSegment={isViewingHistoricalSegment}
            sending={sending}
            reviewRunning={reviewRunning}
            enableArtifactPreview={enableArtifactPreview}
            enableSquadPlugin={enableSquadPlugin}
            highlightedMessageId={highlightedMessageId}
            onOpenPersonaProfile={onOpenPersonaProfile}
            onOpenOriginRoom={onOpenOriginRoom}
            onPreviewImage={handlePreviewImage}
            onOpenArtifact={onOpenArtifact}
            onOpenSquadBoard={onOpenSquadBoard}
            onExecuteSquadPlan={onExecuteSquadPlan}
            onRewindToMessage={onRewindToMessage}
            onContinueAborted={onContinueAborted}
          />

          {/* Inline Background-Job / Resource-Queue / Waiting-Schedule Stopwatch Capsule under latest reply */}
          {!sending &&
            !reviewRunning &&
            !isViewingHistoricalSegment &&
            showWaitingScheduleCapsule &&
            activeBackgroundOrWait && (
              <div className="flex w-full min-w-0 gap-2.5">
                <div className="w-8 shrink-0" aria-hidden="true" />
                <div className="flex min-w-0 flex-1 items-start">
                  <button
                    type="button"
                    onClick={() =>
                      onOpenScheduler?.({
                        mode: "execute",
                        roomId: room.id,
                        taskId: activeBackgroundOrWait.taskId,
                      })
                    }
                    title={
                      activeBackgroundOrWait.kind === "background_running"
                        ? language === "en"
                          ? `${activeBackgroundOrWait.title}${activeBackgroundOrWait.pid ? ` (PID ${activeBackgroundOrWait.pid})` : ""} · Running in background`
                          : `${activeBackgroundOrWait.title}${activeBackgroundOrWait.pid ? ` (PID ${activeBackgroundOrWait.pid})` : ""} · 后台运行中，点击查看定时复查`
                        : activeBackgroundOrWait.kind === "resource_queued"
                          ? language === "en"
                            ? `${activeBackgroundOrWait.title} · Queued behind Traffic Light (wakes automatically when slot frees)`
                            : `${activeBackgroundOrWait.title} · 算力红绿灯排队中（槽位空闲即秒级唤醒）`
                          : activeBackgroundOrWait.count > 1
                            ? language === "en"
                              ? `${activeBackgroundOrWait.title} (+${activeBackgroundOrWait.count - 1} more) · Click to view scheduled executions`
                              : `${activeBackgroundOrWait.title}（另有 ${activeBackgroundOrWait.count - 1} 个定时等待）· 点击查看右侧定时执行`
                            : language === "en"
                              ? `${activeBackgroundOrWait.title} · Click to view scheduled executions`
                              : `${activeBackgroundOrWait.title} · 点击查看右侧定时执行`
                    }
                    className={`group inline-flex max-w-full cursor-pointer flex-wrap items-center gap-2 rounded-full px-3 py-1.5 text-[12px] font-medium ring-1 shadow-2xs transition ${
                      activeBackgroundOrWait.kind === "background_running"
                        ? "bg-teal-50 text-teal-700 ring-teal-200/80 hover:bg-teal-100/80"
                        : "bg-amber-50 text-amber-700 ring-amber-200/80 hover:bg-amber-100/80"
                    }`}
                  >
                    {activeBackgroundOrWait.kind === "background_running" ? (
                      <>
                        <Activity className="h-3.5 w-3.5 shrink-0 text-teal-600" strokeWidth={2.1} />
                        <span className="inline-flex shrink-0 items-center gap-1.5">
                          <span>{language === "en" ? "Running in background" : "后台运行中"}</span>
                          <span className="sidebar-status-dot-pulse h-1.5 w-1.5 rounded-full bg-teal-500" />
                        </span>
                        {headerElapsedStopwatch && (
                          <span className="rounded-full bg-teal-100 px-2 py-0.5 font-mono text-[11.5px] font-semibold tabular-nums text-teal-800">
                            {language === "en" ? `Elapsed ${headerElapsedStopwatch}` : `已运行 ${headerElapsedStopwatch}`}
                          </span>
                        )}
                        {headerWaitingCountdown && (
                          <span className="text-[11px] text-teal-600/90 tabular-nums">
                            {language === "en" ? `Check in ${headerWaitingCountdown}` : `${headerWaitingCountdown} 后复查`}
                          </span>
                        )}
                      </>
                    ) : activeBackgroundOrWait.kind === "resource_queued" ? (
                      <>
                        <Clock className="h-3.5 w-3.5 shrink-0 text-amber-600" strokeWidth={2.1} />
                        <span className="inline-flex shrink-0 items-center">
                          <span>
                            {language === "en"
                              ? `Queued #${activeBackgroundOrWait.queuePosition ?? 1}`
                              : `算力排队 #${activeBackgroundOrWait.queuePosition ?? 1}`}
                            {activeBackgroundOrWait.blockerNames?.length
                              ? language === "en"
                                ? ` · Waiting for ${activeBackgroundOrWait.blockerNames[0]}`
                                : ` · 等 ${activeBackgroundOrWait.blockerNames[0]} 释放`
                              : ""}
                          </span>
                          <span
                            className="sidebar-typing-dots ml-[3px] inline-flex shrink-0 items-center gap-[2.5px] pt-[1px]"
                            aria-hidden="true"
                          >
                            <span />
                            <span />
                            <span />
                          </span>
                        </span>
                        {headerElapsedStopwatch && (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 font-mono text-[11.5px] font-semibold tabular-nums text-amber-800">
                            {language === "en" ? `Waited ${headerElapsedStopwatch}` : `已等 ${headerElapsedStopwatch}`}
                          </span>
                        )}
                        {headerWaitingCountdown && (
                          <span className="text-[11px] text-amber-600/90 tabular-nums">
                            {language === "en"
                              ? `Auto-wake on free · ${headerWaitingCountdown}`
                              : `空闲即秒醒 · ${headerWaitingCountdown}`}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <AlarmClock className="h-3.5 w-3.5 shrink-0 text-amber-600" strokeWidth={2.1} />
                        <span className="inline-flex shrink-0 items-center">
                          <span>{language === "en" ? "Waiting" : "正在等待"}</span>
                          <span
                            className="sidebar-typing-dots ml-[3px] inline-flex shrink-0 items-center gap-[2.5px] pt-[1px]"
                            aria-hidden="true"
                          >
                            <span />
                            <span />
                            <span />
                          </span>
                        </span>
                        {headerWaitingCountdown && (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 font-mono text-[11.5px] font-semibold tabular-nums text-amber-800">
                            {headerWaitingCountdown}
                          </span>
                        )}
                        {activeBackgroundOrWait.count > 1 && (
                          <span className="shrink-0 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-amber-800">
                            +{activeBackgroundOrWait.count - 1}
                          </span>
                        )}
                      </>
                    )}
                  </button>
                </div>
                <div className="w-8 shrink-0" aria-hidden="true" />
              </div>
            )}

          {/* Live Streaming Single/Host Reply */}
          {sending && (() => {
            const liveSpeaker = streamingPersona || activePersona;
            return (
              <div data-live-reply-head="true" className="flex w-full min-w-0 gap-2.5">
                <PersonaAvatar
                  avatar={liveSpeaker?.avatar}
                  name={liveSpeaker?.name}
                  unknown={!isGroup && liveSpeaker?.profileInitialized === false}
                  className="h-8 w-8 rounded-xl shadow-2xs"
                  emojiClassName="text-base"
                />
                <div className="flex min-w-0 flex-1 flex-col items-start">
                  {isGroup && liveSpeaker && (
                    <div className="mb-1 flex items-center gap-1.5 px-0.5 text-[11px] font-medium text-slate-500">
                      <span>{liveSpeaker.name}</span>
                      {streamingBadgeText && (
                        <span className="inline-flex items-center rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 ring-1 ring-indigo-200/70">
                          {streamingBadgeText}
                        </span>
                      )}
                    </div>
                  )}

                  <ExecutionTimeline
                    steps={
                      streamingSteps.length > 0
                        ? streamingSteps
                        : [
                            {
                              id: "boot",
                              kind: "thinking",
                              title: language === "en" ? "Warming up" : "正在梳理思路",
                              state: "active",
                            },
                          ]
                    }
                    live
                    startedAt={streamingStartedAt}
                    hasStartedText={Boolean(streamingText)}
                    hasPendingApproval={pendingApprovals.length > 0}
                  />

                  {pendingApprovals.length > 0 && onResolveApproval && (
                    <div className="w-full space-y-2">
                      {pendingApprovals.map((req) => (
                        <PermissionPromptCard
                          key={req.requestId}
                          request={req}
                          onResolve={onResolveApproval}
                        />
                      ))}
                    </div>
                  )}

                  <LiveStreamingReplyBubble
                    streamingText={streamingText}
                    sending={sending}
                    roomId={room.id}
                    language={language}
                    enableSquadPlugin={Boolean(enableSquadPlugin)}
                    onOpenArtifact={onOpenArtifact}
                  />
                </div>
                <div className="w-8 shrink-0" aria-hidden="true" />
              </div>
            );
          })()}

          {/* Live Parallel Cross-Review (`@所有人`) Cards Inline in Group Stream */}
          {liveReview && (
            <div className="w-full min-w-0 space-y-2.5">
              <div className="flex justify-end">
                <div className="tedcub-user-bubble max-w-[88%] rounded-2xl px-3.5 py-2.5 sm:max-w-[84%]">
                  <div className="mb-1 flex items-center justify-between gap-3 text-[10.5px] font-medium text-white/95">
                    <span>📢 @所有人 · 并行交叉审核中</span>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-[14px] leading-relaxed">
                    {liveReview.topic}
                  </div>
                </div>
              </div>

              <div data-live-reply-head="true" className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                {liveReview.members.map((m) => (
                  <div
                    key={m.personaId}
                    className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-indigo-200/80 bg-white p-3.5 shadow-2xs"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <PersonaAvatar
                          avatar={m.avatar}
                          name={m.name}
                          className="h-7 w-7 rounded-lg"
                          emojiClassName="text-sm"
                        />
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-slate-900">
                            {m.name}
                          </div>
                          {m.focus && (
                            <div className="truncate text-[10.5px] text-indigo-600/90">
                              {m.focus}
                            </div>
                          )}
                        </div>
                      </div>
                      <span className="shrink-0 text-[10.5px] text-slate-400">
                        {m.status === "done" ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600">
                            <CheckCircle2 className="h-3 w-3" /> 完成
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-slate-500">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            {m.status === "streaming"
                              ? language === "en"
                                ? "Writing"
                                : "撰写回复中"
                              : language === "en"
                                ? "Thinking"
                                : "独立思考中"}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="min-w-0 flex-1 text-xs text-slate-700">
                      {m.text ? (
                        <MarkdownRenderer
                          text={m.text}
                          streaming={m.status === "streaming"}
                          onOpenArtifact={onOpenArtifact}
                        />
                      ) : (
                        <div className="py-3 text-slate-400">正在独立审阅…</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {liveReview.leadSummary && (
                <div className="flex items-start gap-2.5 pt-1">
                  <PersonaAvatar
                    avatar={liveReview.leadSummary.avatar}
                    name={liveReview.leadSummary.name}
                    className="h-8 w-8 shrink-0 rounded-xl"
                    emojiClassName="text-base"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                      <span className="font-medium text-slate-700">
                        {liveReview.leadSummary.name}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600">
                        {liveReview.leadSummary.status === "streaming" && (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        )}
                        {language === "en" ? "Main-Line Report" : "主控汇总报告"}
                      </span>
                    </div>
                    <div className="w-full py-0.5 text-slate-800">
                      {liveReview.leadSummary.text ? (
                        <MarkdownRenderer
                          text={liveReview.leadSummary.text}
                          streaming={liveReview.leadSummary.status === "streaming"}
                          onOpenArtifact={onOpenArtifact}
                        />
                      ) : (
                        <div className="text-xs text-slate-400">
                          {language === "en"
                            ? "Consolidating everyone's feedback…"
                            : "正在整合各方意见并形成主线结论…"}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Codex-style Minimalist Bottom Composer + Seamless Top-Docked Drawer (Steps / Interactive Q&A) */}
      <footer className="w-full min-w-0 shrink-0 bg-gradient-to-t from-[#f8fafc] via-[#f8fafc] to-transparent px-3 pb-4 pt-1.5 max-md:pb-[calc(1rem+env(safe-area-inset-bottom,0px))] sm:px-6 lg:px-8">
        <div className="relative mx-auto w-full min-w-0">
          {/* Floating Scroll Action Button: anchored dead-center right above the composer & any docked tray.
              - Green ↓: new AI replies arrived while reading older messages above → jump to first new reply's avatar top.
              - White ↓: scrolled up away from bottom → jump to bottom.
              - Transient White ↑: triggered for 4s when manually scrolling to the very bottom of a long reply → jump to latest reply's avatar top, then smoothly fades out (re-triggered by another downward scroll at bottom). */}
          {(() => {
            const activeKind: "unread-down" | "down" | "up" | null = pendingNewReplyAnchorId
              ? "unread-down"
              : showScrollBottomBtn
                ? "down"
                : showBackToHeadBtn
                  ? "up"
                  : null;
            if (activeKind) {
              lastFloatingBtnKindRef.current = activeKind;
            }
            const displayKind = activeKind ?? lastFloatingBtnKindRef.current;
            const visible = activeKind !== null;
            const label =
              displayKind === "unread-down"
                ? language === "en"
                  ? "Jump to new reply"
                  : "跳到新回复开头"
                : displayKind === "up"
                  ? language === "en"
                    ? "Back to start of latest message"
                    : "回到最新消息开头"
                  : language === "en"
                    ? "Jump to latest message"
                    : "跳到最新消息";
            return (
              <button
                type="button"
                onClick={handleFloatingDownClick}
                onMouseEnter={() => {
                  if (showBackToHeadBtn) {
                    backToHeadHoveredRef.current = true;
                    clearBackToHeadTimer();
                  }
                }}
                onMouseLeave={() => {
                  if (backToHeadHoveredRef.current) {
                    backToHeadHoveredRef.current = false;
                    if (showBackToHeadBtn) {
                      scheduleBackToHeadAutoHide();
                    }
                  }
                }}
                title={label}
                aria-label={label}
                aria-hidden={!visible}
                tabIndex={visible ? 0 : -1}
                className={`absolute bottom-full left-1/2 z-20 mb-2.5 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border shadow-md transition-all duration-300 ${
                  visible
                    ? "opacity-100 scale-100"
                    : "pointer-events-none opacity-0 scale-90"
                } ${
                  displayKind === "unread-down"
                    ? "tedcub-scroll-btn-unread border-emerald-500 bg-emerald-500 text-white shadow-[0_4px_14px_rgba(16,185,129,0.38)] hover:border-emerald-600 hover:bg-emerald-600"
                    : "border-slate-200/90 bg-white/95 text-slate-600 hover:bg-slate-900 hover:text-white"
                }`}
              >
                {displayKind === "up" ? (
                  <ArrowUp className="h-4 w-4" />
                ) : (
                  <ArrowDown className="h-4 w-4" />
                )}
              </button>
            );
          })()}
          {!sending &&
          !reviewRunning &&
          interactivePrompt &&
          onSubmitInteractivePrompt &&
          onDismissInteractivePrompt ? (
            <InteractivePromptTray
              prompt={interactivePrompt}
              disabled={sending || reviewRunning}
              onSubmit={onSubmitInteractivePrompt}
              onDismiss={onDismissInteractivePrompt}
            />
          ) : taskPlan && onDismissTaskPlan ? (
            <TaskPlanTray plan={taskPlan} onDismiss={onDismissTaskPlan} />
          ) : null}
          <div className="relative z-10">
            <ChatComposer
              value={inputText}
              attachments={attachments}
              disabled={sending || reviewRunning}
              streaming={sending || reviewRunning}
              stopping={stopping}
              allowSendWhileStreaming={true}
              isGroup={isGroup}
              currentRoomId={room.id}
              groupMembers={room.personas}
              rooms={allRooms}
              runningRoomIds={runningRoomIds}
              hub={hub}
              health={health}
              roomPreferredLlm={room.preferredLlm}
              roomAuthState={room.authState}
              enableMentions={enableMentions}
              placeholder={
                sending || reviewRunning
                  ? t("chat.composerStreamingPlaceholder")
                  : isGroup
                    ? !defaultGroupSpeaker?.isPipelineCoordinated && defaultGroupSpeaker?.persona
                      ? language === "en"
                        ? `Message @member like a 1-on-1 chat, or send directly to ${defaultGroupSpeaker.persona.name} (@all for coordinated review/tasks)…`
                        : `输入 @ 某位搭档如同单独聊天，直接发则继续与「${defaultGroupSpeaker.persona.name}」对话（@所有人 由主控统筹协同）…`
                      : t("chat.composerGroupPlaceholder")
                    : t("chat.composerPlaceholder")
              }
              onChange={onInputChange}
              onAttachmentsChange={onAttachmentsChange}
              onSubmit={handleComposerSend}
              onStop={onStop}
              onRequestStopByEsc={onRequestStopByEsc}
              onSelectModel={onSelectModel}
              onOpenModelSettings={onOpenModelSettings}
              contextTelemetry={roomContextTelemetry}
              onForceRollover={onForceRollover}
              onOpenTokenOptimization={onOpenTokenOptimization}
              onOpenQuotaMonitor={onOpenQuotaMonitor}
              onSelectAuthPreset={onSelectAuthPreset}
              onOpenAuthSettings={onOpenAuthSettings}
              onOpenArtifact={onOpenArtifact}
              onNotice={onNotice}
              inputRefExternal={composerRef}
            />
          </div>
        </div>
      </footer>

      {/* Image Lightbox Preview */}
      {previewImage && (
        <div
          onClick={() => setPreviewImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-6"
        >
          <button
            type="button"
            onClick={() => setPreviewImage(null)}
            className="absolute right-5 top-5 flex h-9 w-9 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={previewImage.url}
            alt={previewImage.name}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[88vh] max-w-[92vw] rounded-xl object-contain shadow-2xl"
          />
        </div>
      )}
    </div>
  );
}
