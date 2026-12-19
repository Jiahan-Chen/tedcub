import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Download,
  FileText,
  Folder,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  Settings2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  Upload,
  X,
} from "lucide-react";
import {
  api,
  type ChatAttachment,
  type HealthInfo,
  type LlmProviderMode,
  type PermissionProfilePreset,
  type Persona,
  type ProviderModulePublicState,
  type RoomAuthState,
  type SopHubSnapshot,
  type VirtualRoom,
} from "../api";
import {
  defaultComposerPluginRegistry,
  type ActiveTriggerResolution,
  type ComposerPluginRegistry,
  type ComposerSuggestion,
} from "../composer";
import { useAppPreferences } from "../preferences";
import { shellBridge, type NativePickedLocalPathItem } from "../shell-bridge";
import { computeScrollIntoContainerTop } from "../utils/room-status";
import type { ContextTelemetryView } from "../utils/context-telemetry";
import { loadLlmCatalog, useLlmCatalog } from "../utils/llm-catalog-store";
import {
  buildSubmitModelId,
  deriveFallbackModels,
  pickFallbackEffort,
  resolveComposerSelection,
  resolveStoredComposerEffort,
  type CatalogModel,
  type LlmCatalog,
} from "../utils/llm-effort";
import { ComposerContextMeter } from "./ComposerContextMeter";
import { ComposerEffortPicker } from "./ComposerEffortPicker";
import { ComposerQuotaIndicator } from "./ComposerQuotaIndicator";
import { PersonaAvatar } from "./PersonaAvatar";
import { ProviderLogo } from "./ProviderLogo";

const MAX_TEXTAREA_HEIGHT_PX = 180;

function formatBytes(size: number): string {
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)}MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}

function getProviderShortLabelForMode(
  mode: LlmProviderMode | string | undefined,
  health: HealthInfo | null | undefined,
  isZh: boolean,
): string {
  switch (mode) {
    case "gemini-cli":
      return "Antigravity";
    case "claude-cli":
      return "Claude";
    case "codex-cli":
      return "Codex";
    case "opencode-cli":
      return "OpenCode";
    case "ninerouter":
      return "9Router";
    case "zengate":
      return "ZenGate";
    case "ollama":
      return "Ollama";
    case "openai-compatible":
      return isZh ? "独立 API" : "Custom API";
    case "demo":
      return isZh ? "离线演示" : "Demo";
    default: {
      const matched = health?.providers?.find((p) => p.id === mode);
      if (matched) return isZh ? matched.shortNameZh || matched.shortName : matched.shortName;
      return isZh ? "模型" : "Model";
    }
  }
}

function getAvailableModelsForMode(
  mode: LlmProviderMode,
  health: HealthInfo | null | undefined,
): string[] {
  if (!health) return [];
  const mod = health.modules?.find((m) => m.id === mode);
  let list: string[] = [];
  if (mod && mod.models.length > 0) {
    list = mod.models;
  } else if (mode === "gemini-cli") {
    // Cold-start offline fallback only; live `agy models` catalog is the source of truth.
    list = health.llm.geminiCliModels || [
      "gemini-helium-xhigh",
      "gemini-helium-high",
      "gemini-helium-medium",
      "gemini-helium-low",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-4-neon-xhigh",
      "gemini-4-neon-high",
      "gemini-4-neon-medium",
      "gemini-4-neon-low",
      "gemini-4-carbon-high",
      "gemini-4-carbon-medium",
      "gemini-4-carbon-low",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-neon",
      "claude-opus-5-5-high",
      "claude-opus-5-5-medium",
      "claude-opus-5-5-low",
      "claude-sonnet-5-5-high",
      "claude-sonnet-5-5-medium",
      "claude-sonnet-5-5-low",
    ];
  } else if (mode === "claude-cli" || mode === "codex-cli" || mode === "opencode-cli") {
    const matched = health.providers?.find((p) => p.id === mode);
    list = matched?.presetModels || [];
  } else if (mode === "ollama") {
    list =
      health.llm.mode === "ollama"
        ? (health.llm.availableModels || []).map((m) => m.id)
        : [];
  } else if (mode === "ninerouter" || mode === "zengate") {
    const liveList =
      health.llm.mode === mode ? (health.llm.availableModels || []).map((m) => m.id) : [];
    if (liveList.length > 0) {
      list = liveList;
    } else {
      const matched = health.providers?.find((p) => p.id === mode);
      list = matched?.presetModels || [];
    }
  } else if (mode === "openai-compatible") {
    list = health.llm.mode === "openai-compatible" && health.llm.model ? [health.llm.model] : [];
  } else {
    list = ["demo-local"];
  }
  return Array.from(new Set<string>(list.filter(Boolean)));
}

/**
 * Live/available model entries (with effort levels) for a mode: the backend catalog when it lists
 * models for the mode, otherwise the health lists with agy `-low/-high` variants merged locally.
 * Historical active models that are no longer in the catalog are echoed separately without
 * polluting the live selectable catalog.
 */
function getCatalogModelsForMode(
  mode: LlmProviderMode,
  health: HealthInfo | null | undefined,
  catalog: LlmCatalog | null,
): CatalogModel[] {
  const fromCatalog = catalog?.providers.find((p) => p.mode === mode)?.models || [];
  if (fromCatalog.length > 0) {
    return fromCatalog;
  }
  return deriveFallbackModels(mode, getAvailableModelsForMode(mode, health));
}

const AUTH_PRESET_OPTIONS: Array<{
  id: PermissionProfilePreset;
  shortZh: string;
  shortEn: string;
  titleZh: string;
  titleEn: string;
  badgeZh?: string;
  badgeEn?: string;
  descZh: string;
  descEn: string;
}> = [
  {
    id: "readonly",
    shortZh: "只读观察",
    shortEn: "Read-Only",
    titleZh: "只读观察",
    titleEn: "Read-Only",
    badgeZh: "默认",
    badgeEn: "Default",
    descZh: "只读分析，禁止改文件，终端与扩展工具逐次确认",
    descEn: "Read & analyze only; blocks edits, asks before shell or external tools",
  },
  {
    id: "workspace",
    shortZh: "审批执行",
    shortEn: "Ask to Act",
    titleZh: "审批执行",
    titleEn: "Ask to Act",
    badgeZh: "平衡",
    badgeEn: "Balanced",
    descZh: "读取与安全查询自动放行，修改文件与执行命令前弹窗确认",
    descEn: "Safe reads auto-allow; edits & commands prompt for approval",
  },
  {
    id: "full-auto",
    shortZh: "全自动",
    shortEn: "Full Auto",
    titleZh: "全自动",
    titleEn: "Full Auto",
    badgeZh: "免打扰",
    badgeEn: "Hands-Free",
    descZh: "非高危操作免弹窗执行，仍硬拦截敏感路径与破坏性命令",
    descEn: "Auto-runs non-destructive actions; keeps sensitive guards",
  },
];

const EMPTY_PERSONAS: Persona[] = [];
const EMPTY_ROOMS: VirtualRoom[] = [];
const EMPTY_STRING_LIST: string[] = [];

export function ChatComposer({
  value,
  attachments,
  disabled = false,
  streaming = false,
  stopping = false,
  allowSendWhileStreaming = false,
  placeholder,
  isGroup = false,
  currentRoomId,
  groupMembers = EMPTY_PERSONAS,
  rooms = EMPTY_ROOMS,
  runningRoomIds = EMPTY_STRING_LIST,
  health = null,
  roomPreferredLlm = null,
  roomAuthState = null,
  draftAuthPreset = null,
  pluginRegistry = defaultComposerPluginRegistry,
  enableMentions = true,
  autoFocus = false,
  minRows = 1,
  onChange,
  onAttachmentsChange,
  onSubmit,
  onStop,
  onRequestStopByEsc,
  onSelectModel,
  onOpenModelSettings,
  onSelectAuthPreset,
  onOpenAuthSettings,
  onOpenArtifact,
  onNotice,
  inputRefExternal,
  contextTelemetry = null,
  onForceRollover,
  onOpenTokenOptimization,
  onOpenQuotaMonitor,
}: {
  value: string;
  attachments: ChatAttachment[];
  disabled?: boolean;
  streaming?: boolean;
  stopping?: boolean;
  allowSendWhileStreaming?: boolean;
  placeholder?: string;
  isGroup?: boolean;
  currentRoomId?: string;
  groupMembers?: Persona[];
  rooms?: VirtualRoom[];
  runningRoomIds?: string[];
  hub?: SopHubSnapshot | null;
  health?: HealthInfo | null;
  roomPreferredLlm?: { mode: string; model: string; effort?: string | null } | null;
  roomAuthState?: RoomAuthState | null;
  draftAuthPreset?: PermissionProfilePreset | null;
  pluginRegistry?: ComposerPluginRegistry;
  enableMentions?: boolean;
  autoFocus?: boolean;
  minRows?: number;
  onChange: (val: string) => void;
  onAttachmentsChange: (
    next: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[]),
    targetRoomKey?: string,
  ) => void;
  onSubmit: () => void;
  onStop?: () => void;
  onRequestStopByEsc?: () => void;
  onSelectModel?: (
    modelId: string,
    mode?: LlmProviderMode,
    effort?: string | null,
  ) => Promise<void> | void;
  onOpenModelSettings?: () => void;
  onSelectAuthPreset?: (preset: PermissionProfilePreset) => Promise<void> | void;
  onOpenAuthSettings?: () => void;
  onOpenArtifact?: (path: string, label?: string) => void;
  onNotice?: (message: string) => void;
  inputRefExternal?: React.RefObject<HTMLTextAreaElement | null>;
  /** Current room's context occupancy / cache telemetry (rooms only; drafts pass null). */
  contextTelemetry?: ContextTelemetryView | null;
  onForceRollover?: () => Promise<void> | void;
  onOpenTokenOptimization?: () => void;
  onOpenQuotaMonitor?: () => void;
}) {
  const { language, fontScale } = useAppPreferences();
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRefExternal ?? internalRef;
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mentionListRef = useRef<HTMLDivElement | null>(null);
  const [mentionPopoverLayout, setMentionPopoverLayout] = useState<{
    placement: "above" | "below";
    maxHeightPx: number;
  }>({ placement: "above", maxHeightPx: 320 });

  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [activeCaret, setActiveCaret] = useState<number | null>(null);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState<number>(0);
  const [selectedMentionMap, setSelectedMentionMap] = useState<Map<string, ComposerSuggestion>>(
    () => new Map(),
  );
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [switchingEffort, setSwitchingEffort] = useState(false);
  const [authPickerOpen, setAuthPickerOpen] = useState(false);
  const [switchingAuth, setSwitchingAuth] = useState(false);
  const [pickerModuleId, setPickerModuleId] = useState<LlmProviderMode | null>(null);
  const [ollamaPullState, setOllamaPullState] = useState<{
    model: string;
    status: string;
    percent: number;
    completedBytes?: number;
    totalBytes?: number;
    error?: string;
  } | null>(null);
  const [ollamaCustomModel, setOllamaCustomModel] = useState("");
  const ollamaPullAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      ollamaPullAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (autoFocus) {
      textareaRef.current?.focus();
    }
  }, [autoFocus, textareaRef]);

  // Smooth auto-growing height up to MAX_TEXTAREA_HEIGHT_PX, then switches to scrollable
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const minPx = minRows > 1 ? 62 : 42;
    const desired = Math.max(minPx, el.scrollHeight);
    if (desired > MAX_TEXTAREA_HEIGHT_PX) {
      el.style.height = `${MAX_TEXTAREA_HEIGHT_PX}px`;
      el.style.overflowY = "auto";
    } else {
      el.style.height = `${desired}px`;
      el.style.overflowY = "hidden";
    }
  }, [value, minRows, fontScale, textareaRef]);

  const activeTrigger = useMemo<ActiveTriggerResolution | null>(() => {
    if (!enableMentions || activeCaret === null) return null;
    return pluginRegistry.resolveAtCaret(value, activeCaret, {
      isGroup,
      currentRoomId,
      groupMembers,
      rooms,
      runningRoomIds,
    });
  }, [enableMentions, activeCaret, value, pluginRegistry, isGroup, currentRoomId, groupMembers, rooms, runningRoomIds]);

  const suggestions = activeTrigger?.suggestions ?? [];
  const isZh = language === "zh-CN";
  const resolvedPlaceholder =
    placeholder ||
    (isZh
      ? "输入消息，可拖入文件、粘贴图片或 @ 搭档接入摘要…"
      : "Message Tedcub, drop files, paste images, or @ mention a partner…");

  const enabledModules = useMemo<ProviderModulePublicState[]>(() => {
    const list = (health?.modules || []).filter((m) => m.enabled);
    if (list.length > 0) return list;
    return [];
  }, [health?.modules]);

  const effectiveMode: LlmProviderMode = useMemo(() => {
    if (!health) return "demo";
    const prefMode = roomPreferredLlm?.mode as LlmProviderMode | undefined;
    if (prefMode) {
      const prefEnabled = enabledModules.some((m) => m.id === prefMode);
      if (prefEnabled || prefMode === health.llm.mode) {
        return prefMode;
      }
    }
    return health.llm.mode;
  }, [health, roomPreferredLlm?.mode, enabledModules]);

  const activeModelId = useMemo(() => {
    if (!health) return "demo-local";
    if (roomPreferredLlm?.mode === effectiveMode && roomPreferredLlm.model?.trim()) {
      return roomPreferredLlm.model.trim();
    }
    if (health.llm.mode === effectiveMode && health.llm.model?.trim()) {
      return health.llm.model.trim();
    }
    const mod = enabledModules.find((m) => m.id === effectiveMode);
    return mod?.defaultModel || health.llm.model || "demo-local";
  }, [health, roomPreferredLlm, effectiveMode, enabledModules]);

  const providerShortLabel = useMemo(
    () => getProviderShortLabelForMode(effectiveMode, health, isZh),
    [effectiveMode, health, isZh],
  );

  // Synchronize picker tab to current room's active module whenever opened
  useEffect(() => {
    if (!modelPickerOpen) return;
    if (enabledModules.some((m) => m.id === effectiveMode)) {
      setPickerModuleId(effectiveMode);
    } else if (enabledModules.length > 0) {
      setPickerModuleId(enabledModules[0].id as LlmProviderMode);
    } else {
      setPickerModuleId(effectiveMode);
    }
  }, [modelPickerOpen, effectiveMode, enabledModules]);

  const {
    catalog,
    loading: catalogLoading,
    error: catalogError,
  } = useLlmCatalog(Boolean(health));

  const storedEffort = useMemo<string | null>(
    () =>
      resolveStoredComposerEffort({
        effectiveMode,
        activeModelId,
        roomPreferredLlm,
        globalLlm: health?.llm,
      }),
    [effectiveMode, activeModelId, roomPreferredLlm, health?.llm.mode, health?.llm.model, health?.llm.effort],
  );

  const effectiveModels = useMemo(
    () => getCatalogModelsForMode(effectiveMode, health, catalog),
    [effectiveMode, health, catalog],
  );
  const selection = useMemo(
    () => resolveComposerSelection(effectiveModels, activeModelId, storedEffort),
    [effectiveModels, activeModelId, storedEffort],
  );
  const displayModelId = selection.displayModel || activeModelId;
  const displayModelLabel = selection.entry?.label || displayModelId;
  const isHistoricalActiveModel = Boolean(activeModelId && !selection.entry);

  const viewingModuleId: LlmProviderMode = pickerModuleId || effectiveMode;
  const viewingModuleModels = useMemo(
    () =>
      viewingModuleId === effectiveMode
        ? effectiveModels
        : getCatalogModelsForMode(viewingModuleId, health, catalog),
    [viewingModuleId, effectiveMode, effectiveModels, health, catalog],
  );
  const viewingModuleShortLabel = useMemo(
    () => getProviderShortLabelForMode(viewingModuleId, health, isZh),
    [viewingModuleId, health, isZh],
  );
  const viewingModuleState = useMemo(
    () => enabledModules.find((m) => m.id === viewingModuleId) || null,
    [enabledModules, viewingModuleId],
  );
  const effectiveModuleState = useMemo(
    () => enabledModules.find((m) => m.id === effectiveMode) || null,
    [enabledModules, effectiveMode],
  );
  const hasMultipleModules = enabledModules.length >= 2;

  useEffect(() => {
    setActiveSuggestionIdx(0);
  }, [activeTrigger?.match.query, activeTrigger?.plugin.id, suggestions.length]);

  useEffect(() => {
    if (!value) {
      setActiveCaret(null);
    }
  }, [value]);

  // Always reset multi-select picks whenever the `@` popup closes or room switches
  useEffect(() => {
    if (!activeTrigger) {
      setSelectedMentionMap((prev) => (prev.size === 0 ? prev : new Map()));
    }
  }, [activeTrigger]);

  // Clear transient composer UI state when switching rooms/roles
  useEffect(() => {
    setActiveCaret(null);
    setDragActive(false);
    setSelectedMentionMap(new Map());
  }, [currentRoomId]);

  const syncTriggerState = (text: string, caret: number) => {
    if (!text) {
      setActiveCaret(null);
      return;
    }
    setActiveCaret(caret);
  };

  const insertTextsAtTrigger = (texts: string[]) => {
    const el = textareaRef.current;
    if (!activeTrigger || texts.length === 0) return;
    const startIdx = activeTrigger.match.startIndex;
    const caret = el?.selectionStart ?? activeCaret ?? value.length;
    const joined = texts.join("");
    const next = value.slice(0, startIdx) + joined + value.slice(caret);
    onChange(next);
    setSelectedMentionMap(new Map());
    setActiveCaret(null);
    requestAnimationFrame(() => {
      if (!el) return;
      const pos = startIdx + joined.length;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const toggleSuggestionSelection = (cand: ComposerSuggestion) => {
    setSelectedMentionMap((prev) => {
      const next = new Map(prev);
      if (next.has(cand.id)) {
        next.delete(cand.id);
      } else {
        next.set(cand.id, cand);
      }
      return next;
    });
  };

  const applySuggestion = (cand: ComposerSuggestion, forceSingleInsert = false) => {
    if (!activeTrigger) return;
    if (activeTrigger.plugin.multiSelect && !cand.disableMultiSelect && !forceSingleInsert) {
      toggleSuggestionSelection(cand);
      return;
    }
    insertTextsAtTrigger([cand.insertText]);
  };

  const confirmSelectedMentions = () => {
    if (selectedMentionMap.size === 0) return;
    const texts = Array.from(selectedMentionMap.values()).map((c) => c.insertText);
    insertTextsAtTrigger(texts);
  };

  const currentRoomIdRef = useRef(currentRoomId);
  currentRoomIdRef.current = currentRoomId;
  const onAttachmentsChangeRef = useRef(onAttachmentsChange);
  onAttachmentsChangeRef.current = onAttachmentsChange;

  const appendLocalPathItems = (items: NativePickedLocalPathItem[]) => {
    if (!items || items.length === 0) return;
    const uploadTargetKey = currentRoomIdRef.current || "__draft__";
    const incoming: ChatAttachment[] = items.slice(0, 12).map((item) => ({
      id: `path_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: item.name,
      mimeType: item.mimeType || (item.kind === "folder" ? "inode/directory" : "application/octet-stream"),
      size: typeof item.size === "number" ? item.size : 0,
      kind: item.kind,
      localPath: item.path,
      url:
        item.kind === "image"
          ? `/api/artifacts/raw?path=${encodeURIComponent(item.path)}`
          : item.kind === "file"
            ? item.path
            : undefined,
    }));
    onAttachmentsChangeRef.current((prev) => {
      const existingPaths = new Set(
        prev.map((a) => a.localPath).filter((p): p is string => Boolean(p)),
      );
      const unique = incoming.filter((a) => !a.localPath || !existingPaths.has(a.localPath));
      return unique.length > 0 ? [...prev, ...unique] : prev;
    }, uploadTargetKey);
  };

  useEffect(() => {
    const onNativeDragState = (ev: Event) => {
      const active = Boolean((ev as CustomEvent<{ active?: boolean }>).detail?.active);
      setDragActive(active);
    };
    const onNativeFileDrop = (ev: Event) => {
      setDragActive(false);
      const items = (ev as CustomEvent<{ items?: NativePickedLocalPathItem[] }>).detail?.items;
      if (Array.isArray(items) && items.length > 0) {
        appendLocalPathItems(items);
      }
    };
    window.addEventListener("tedcub:native-drag-state", onNativeDragState);
    window.addEventListener("tedcub:native-file-drop", onNativeFileDrop);
    return () => {
      window.removeEventListener("tedcub:native-drag-state", onNativeDragState);
      window.removeEventListener("tedcub:native-file-drop", onNativeFileDrop);
    };
  }, []);

  const handleUploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const uploadTargetKey = currentRoomId || "__draft__";
    setUploading(true);
    try {
      const uploaded: ChatAttachment[] = [];
      for (const file of list.slice(0, 6)) {
        if (file.size > 10 * 1024 * 1024) {
          onNotice?.(
            isZh
              ? `「${file.name}」超过 10MB 限制`
              : `"${file.name}" exceeds the 10 MB limit`,
          );
          continue;
        }
        const att = await api.uploadFile(file);
        uploaded.push(att);
      }
      if (uploaded.length > 0) {
        onAttachmentsChange((prev) => [...prev, ...uploaded], uploadTargetKey);
      }
    } catch (err) {
      onNotice?.(
        isZh
          ? `上传附件失败：${(err as Error).message}`
          : `Failed to upload attachment: ${(err as Error).message}`,
      );
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      await handleUploadFiles(files);
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      await handleUploadFiles(e.dataTransfer.files);
    }
  };

  const handlePickModel = async (entry: CatalogModel, nextMode: LlmProviderMode) => {
    setModelPickerOpen(false);
    if (!onSelectModel) return;
    // Keep the current effort when the new model supports it; otherwise fall back to the model's
    // defaultEffort / first level and persist that together with the model switch.
    const nextEffort = pickFallbackEffort(entry, selection.effort);
    const submitId = buildSubmitModelId(entry, nextEffort);
    if (
      nextMode === effectiveMode &&
      entry.id === selection.entry?.id &&
      nextEffort === selection.effort &&
      !selection.effortFallback
    ) {
      return;
    }
    setSwitchingModel(true);
    try {
      await onSelectModel(submitId, nextMode, nextEffort);
    } finally {
      setSwitchingModel(false);
    }
  };

  const handlePickEffort = async (effort: string) => {
    if (!onSelectModel || !selection.entry) return;
    setSwitchingEffort(true);
    try {
      await onSelectModel(buildSubmitModelId(selection.entry, effort), effectiveMode, effort);
    } finally {
      setSwitchingEffort(false);
    }
  };

  const defaultAuthPreset: PermissionProfilePreset =
    health?.auth?.defaultPreset || health?.auth?.preset || "readonly";
  const currentAuthPreset: PermissionProfilePreset = currentRoomId
    ? roomAuthState?.preset || defaultAuthPreset
    : draftAuthPreset || defaultAuthPreset;
  const currentAuthMeta =
    AUTH_PRESET_OPTIONS.find((item) => item.id === currentAuthPreset) || AUTH_PRESET_OPTIONS[0];
  const roomCustomRuleCount = currentRoomId
    ? Object.keys(roomAuthState?.capabilities || {}).length +
      (roomAuthState?.allowedDirectories?.length || 0) +
      (roomAuthState?.sessionGrants?.length || 0)
    : 0;

  const handlePickAuthPreset = async (nextPreset: PermissionProfilePreset) => {
    setAuthPickerOpen(false);
    if (!onSelectAuthPreset || nextPreset === currentAuthPreset) return;
    setSwitchingAuth(true);
    try {
      await onSelectAuthPreset(nextPreset);
    } finally {
      setSwitchingAuth(false);
    }
  };

  const handleStartOllamaPull = async (rawName: string) => {
    const modelName = rawName.trim();
    if (!modelName) return;
    ollamaPullAbortRef.current?.abort();
    const controller = new AbortController();
    ollamaPullAbortRef.current = controller;
    setOllamaPullState({
      model: modelName,
      status: isZh ? "正在连接 Ollama 仓库…" : "Connecting to Ollama registry…",
      percent: 1,
    });
    let finishedModel: string | null = null;
    try {
      await api.pullOllamaModelStream(
        { model: modelName, autoSelect: true },
        {
          onProgress: (ev) => {
            setOllamaPullState({
              model: ev.model,
              status: ev.status,
              percent: ev.percent,
              completedBytes: ev.completedBytes,
              totalBytes: ev.totalBytes,
            });
          },
          onDone: (ev) => {
            finishedModel = ev.model;
          },
          onError: (msg) => {
            setOllamaPullState((prev) => ({
              model: prev?.model || modelName,
              status: isZh ? "下载失败" : "Download failed",
              percent: prev?.percent || 0,
              error: msg,
            }));
          },
        },
        controller.signal,
      );
      if (!controller.signal.aborted && finishedModel) {
        setOllamaPullState(null);
        setOllamaCustomModel("");
        await onSelectModel?.(finishedModel, "ollama");
        onNotice?.(
          isZh
            ? `本地模型 ${finishedModel} 下载完成，已自动切换并设为就绪。`
            : `Local model ${finishedModel} downloaded and selected.`,
        );
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setOllamaPullState({
          model: modelName,
          status: isZh ? "下载中断" : "Download interrupted",
          percent: 0,
          error: (err as Error)?.message || (isZh ? "下载失败" : "Download failed"),
        });
      }
    }
  };

  const handleCancelOllamaPull = () => {
    ollamaPullAbortRef.current?.abort();
    ollamaPullAbortRef.current = null;
    setOllamaPullState(null);
  };

  const hasDraftInput = Boolean(value.trim()) || attachments.length > 0;
  const isMidFlightAppendReady = Boolean(streaming && allowSendWhileStreaming && hasDraftInput);
  const canSend =
    !uploading &&
    hasDraftInput &&
    (!disabled || (streaming && allowSendWhileStreaming));
  const hasTopAttachmentsZone = attachments.length > 0 || dragActive;

  const hasActiveTrigger = Boolean(activeTrigger);
  const activeTriggerPluginId = activeTrigger?.plugin.id ?? null;

  useLayoutEffect(() => {
    if (!hasActiveTrigger) return;
    const updateLayout = () => {
      const root = composerRootRef.current;
      if (!root || typeof window === "undefined") return;
      const rect = root.getBoundingClientRect();
      let scrollParent: HTMLElement | null = root.parentElement;
      while (scrollParent) {
        const overflowY = window.getComputedStyle(scrollParent).overflowY;
        if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip") {
          break;
        }
        scrollParent = scrollParent.parentElement;
      }
      const parentRect = scrollParent?.getBoundingClientRect();
      const topBoundary = Math.max(56, (parentRect?.top ?? 52) + 8);
      const bottomBoundary = Math.min(
        window.innerHeight - 12,
        (parentRect?.bottom ?? window.innerHeight) - 8,
      );
      const spaceAbove = Math.floor(rect.top - topBoundary - 8);
      const spaceBelow = Math.floor(bottomBoundary - rect.bottom - 8);
      const cap = Math.min(352, Math.floor(window.innerHeight * 0.52));

      const nextPlacement: "above" | "below" =
        spaceAbove < 190 && spaceBelow > spaceAbove + 36 ? "below" : "above";
      const nextMaxHeightPx = Math.max(
        140,
        Math.min(cap, nextPlacement === "below" ? spaceBelow : spaceAbove),
      );
      setMentionPopoverLayout((prev) =>
        prev.placement === nextPlacement && prev.maxHeightPx === nextMaxHeightPx
          ? prev
          : { placement: nextPlacement, maxHeightPx: nextMaxHeightPx },
      );
    };
    updateLayout();
    window.addEventListener("resize", updateLayout);
    return () => window.removeEventListener("resize", updateLayout);
  }, [hasActiveTrigger, activeTriggerPluginId, value, attachments.length]);

  useEffect(() => {
    if (!activeTrigger || suggestions.length === 0) return;
    const container = mentionListRef.current;
    if (!container || container.clientHeight <= 0) return;
    const target = container.querySelector<HTMLElement>(
      `[data-suggestion-idx="${activeSuggestionIdx}"]`,
    );
    if (!target) return;
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const nextTop = computeScrollIntoContainerTop({
      scrollTop: container.scrollTop,
      containerTop: containerRect.top,
      containerBottom: containerRect.bottom,
      itemTop: targetRect.top,
      itemBottom: targetRect.bottom,
    });
    if (nextTop !== null) {
      container.scrollTop = nextTop;
    }
  }, [activeTrigger, suggestions.length, activeSuggestionIdx]);

  return (
    <div
      ref={composerRootRef}
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragActive(false);
        }
      }}
      onDrop={handleDrop}
      className="relative w-full min-w-0"
    >
      {/* Modular Context Editor Trigger Popover (`@` Persona Mention with Default Multi-Select) */}
      {activeTrigger && (
        <div
          style={{ maxHeight: `${mentionPopoverLayout.maxHeightPx}px` }}
          className={`absolute left-0 right-0 z-30 flex flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xl ${
            mentionPopoverLayout.placement === "below" ? "top-full mt-2" : "bottom-full mb-2"
          }`}
        >
          <div className="flex items-center border-b border-slate-100 bg-slate-50/70 px-3 py-1.5">
            <span className="truncate text-[10.5px] font-medium text-slate-500">
              {!isZh && activeTrigger.plugin.headerTextEn
                ? activeTrigger.plugin.headerTextEn
                : activeTrigger.plugin.headerText}
            </span>
          </div>
          {suggestions.length > 0 ? (
            <div ref={mentionListRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {suggestions.map((cand, idx) => {
                const isMultiItem = Boolean(
                  activeTrigger.plugin.multiSelect && !cand.disableMultiSelect,
                );
                const isChecked = isMultiItem && selectedMentionMap.has(cand.id);
                return (
                  <button
                    key={cand.id}
                    type="button"
                    data-suggestion-idx={idx}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applySuggestion(cand);
                    }}
                    onDoubleClick={(e) => {
                      e.preventDefault();
                      applySuggestion(cand, true);
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition ${
                      isChecked
                        ? "bg-blue-50/80 text-slate-900"
                        : idx === activeSuggestionIdx
                          ? "bg-slate-100 text-slate-900"
                          : "text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    <PersonaAvatar
                      avatar={cand.avatar}
                      name={cand.label}
                      className="h-6 w-6 shrink-0 rounded-lg"
                      emojiClassName="text-sm"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-slate-900">
                          {cand.label}
                        </span>
                        {cand.badge && (
                          <span
                            className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                              cand.pinned
                                ? "bg-amber-50 text-amber-700 ring-1 ring-amber-200/70"
                                : "bg-slate-100 text-slate-500"
                            }`}
                          >
                            {cand.badge}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-slate-400">{cand.sublabel}</div>
                    </div>
                    {isMultiItem ? (
                      <span
                        className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border transition ${
                          isChecked
                            ? "border-blue-600 bg-blue-600 text-white shadow-2xs"
                            : "border-slate-300 bg-white text-transparent"
                        }`}
                      >
                        <Check className="h-2.5 w-2.5" strokeWidth={3} />
                      </span>
                    ) : (
                      <span className="shrink-0 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600">
                        {isZh ? "全员并行" : "All"}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-slate-500">
              <AtSign className="h-3.5 w-3.5 text-slate-400" />
              <span>{activeTrigger.plugin.emptyText(activeTrigger.match.query)}</span>
            </div>
          )}
          {activeTrigger.plugin.multiSelect && suggestions.length > 0 && selectedMentionMap.size > 0 && (
            <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/75 px-3 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-[11px] font-medium text-slate-700">
                  {isZh
                    ? `已选 ${selectedMentionMap.size} 位${
                        selectedMentionMap.size === 1 ? "（可继续多选）" : "（本轮一次性接入）"
                      }`
                    : `${selectedMentionMap.size} selected`}
                </span>
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setSelectedMentionMap(new Map());
                  }}
                  className="shrink-0 text-[11px] text-slate-400 transition hover:text-slate-700"
                >
                  {isZh ? "清空" : "Clear"}
                </button>
              </div>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  confirmSelectedMentions();
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white shadow-2xs transition hover:bg-blue-700"
              >
                <Check className="h-3 w-3" strokeWidth={2.5} />
                <span>
                  {selectedMentionMap.size === 1
                    ? isZh
                      ? `插入 ${Array.from(selectedMentionMap.values())[0].insertText.trim()}`
                      : `Insert ${Array.from(selectedMentionMap.values())[0].insertText.trim()}`
                    : isZh
                      ? `确认插入 (${selectedMentionMap.size})`
                      : `Insert (${selectedMentionMap.size})`}
                </span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Hidden File Input (WebKit-safe sr-only) */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="sr-only"
        onChange={(e) => {
          if (e.target.files) {
            void handleUploadFiles(e.target.files);
          }
          e.target.value = "";
        }}
      />

      {/* Codex-style 3-Zone Vertical Composer Container */}
      <div
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            textareaRef.current?.focus();
          }
        }}
        className={`flex flex-col overflow-hidden rounded-[22px] border bg-white shadow-[0_6px_26px_rgba(15,23,42,0.055)] transition ${
          dragActive
            ? "border-blue-400 ring-2 ring-blue-100"
            : "border-slate-200/90 focus-within:border-slate-300/95 focus-within:shadow-[0_8px_30px_rgba(15,23,42,0.08)]"
        }`}
      >
        {/* ZONE 1 (Top): Attached / Dragged Files Tray */}
        {hasTopAttachmentsZone && (
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-100/90 bg-slate-50/55 px-3.5 py-2.5">
            {attachments.map((att) => {
              const targetPath = att.localPath || att.url;
              const isFolder = att.kind === "folder";
              const canOpen = Boolean(
                isFolder ? att.localPath : targetPath && onOpenArtifact,
              );
              const metaLabel = isFolder
                ? isZh
                  ? "文件夹 · 仅传路径"
                  : "Folder · Path"
                : att.localPath
                  ? att.size > 0
                    ? `${formatBytes(att.size)} · ${isZh ? "本地路径" : "Path"}`
                    : isZh
                      ? "本地路径"
                      : "Path"
                  : formatBytes(att.size);
              const handleActivate = () => {
                if (isFolder && att.localPath) {
                  void shellBridge.revealInFileManager(att.localPath);
                  return;
                }
                if (targetPath && onOpenArtifact) {
                  onOpenArtifact(targetPath, att.name);
                }
              };
              return (
                <div
                  key={att.id}
                  onClick={handleActivate}
                  role={canOpen ? "button" : undefined}
                  tabIndex={canOpen ? 0 : undefined}
                  onKeyDown={(e) => {
                    if (canOpen && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      handleActivate();
                    }
                  }}
                  title={att.localPath || att.name}
                  className={`group relative flex max-w-[240px] items-center gap-2 rounded-xl border border-slate-200/80 bg-white px-2 py-1.5 text-xs shadow-2xs transition ${
                    canOpen ? "cursor-pointer hover:border-slate-300 hover:bg-slate-50/70" : ""
                  }`}
                >
                  {att.kind === "image" && att.url ? (
                    <img
                      src={att.url}
                      alt={att.name}
                      className="h-8 w-8 shrink-0 rounded-lg object-cover ring-1 ring-slate-200"
                    />
                  ) : (
                    <span
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ring-1 ${
                        isFolder
                          ? "bg-amber-50 text-amber-600 ring-amber-200/80"
                          : "bg-slate-50 text-slate-500 ring-slate-200/70"
                      }`}
                    >
                      {isFolder ? (
                        <Folder className="h-4 w-4" />
                      ) : att.kind === "image" ? (
                        <ImageIcon className="h-4 w-4" />
                      ) : (
                        <FileText className="h-4 w-4" />
                      )}
                    </span>
                  )}
                  <div className="min-w-0 flex-1 pr-0.5">
                    <div className="truncate font-medium text-slate-700">{att.name}</div>
                    <div className="truncate text-[10.5px] text-slate-400">{metaLabel}</div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      const removeTargetKey = currentRoomId || "__draft__";
                      onAttachmentsChange(
                        (prev) => prev.filter((item) => item.id !== att.id),
                        removeTargetKey,
                      );
                    }}
                    title="Remove"
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-slate-400 transition hover:bg-slate-200 hover:text-slate-700"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
            {dragActive && (
              <div className="flex items-center gap-1.5 rounded-xl border border-dashed border-blue-300 bg-blue-50/70 px-3 py-1.5 text-xs font-medium text-blue-600">
                <Upload className="h-3.5 w-3.5" />
                <span>{isZh ? "松开鼠标附加文件" : "Drop to attach files"}</span>
              </div>
            )}
          </div>
        )}

        {/* ZONE 2 (Middle): Adaptive Text Input Area (Auto-grows up to 180px, then scrolls) */}
        <div className="px-4 pt-3 pb-1.5">
          <textarea
            ref={textareaRef}
            rows={minRows > 1 ? minRows : 1}
            value={value}
            onChange={(e) => {
              onChange(e.target.value);
              syncTriggerState(e.target.value, e.target.selectionStart ?? e.target.value.length);
            }}
            onClick={(e) => {
              const target = e.currentTarget;
              syncTriggerState(target.value, target.selectionStart ?? target.value.length);
            }}
            onBlur={() => {
              setActiveCaret(null);
            }}
            onPaste={(e) => {
              void handlePaste(e);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (activeTrigger && e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setActiveCaret(null);
                return;
              }
              if (e.key === "Escape" && streaming && (onRequestStopByEsc || onStop)) {
                e.preventDefault();
                e.stopPropagation();
                (onRequestStopByEsc || onStop)!();
                return;
              }
              if (activeTrigger && suggestions.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveSuggestionIdx((i) => (i + 1) % suggestions.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveSuggestionIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
                  return;
                }
                if (e.key === "Tab") {
                  e.preventDefault();
                  const cand = suggestions[activeSuggestionIdx];
                  if (cand) {
                    applySuggestion(cand);
                  }
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (activeTrigger.plugin.multiSelect && selectedMentionMap.size > 0) {
                    confirmSelectedMentions();
                  } else {
                    applySuggestion(suggestions[activeSuggestionIdx], true);
                  }
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (canSend) {
                  setActiveCaret(null);
                  onSubmit();
                }
              }
            }}
            placeholder={resolvedPlaceholder}
            className="block w-full min-w-0 resize-none bg-transparent text-[14px] leading-[1.57] text-slate-900 outline-none placeholder:text-slate-400 placeholder:transition-opacity placeholder:duration-150 focus:placeholder:opacity-0"
            style={{
              minHeight: minRows > 1 ? "62px" : "42px",
              maxHeight: `${MAX_TEXTAREA_HEIGHT_PX}px`,
            }}
          />
        </div>

        {/* ZONE 3 (Bottom): Action Bar — Left: `+` & Inline Model Picker | Right: Send / Stop */}
        <div className="@container flex items-center justify-between gap-2 px-2.5 pb-2.5 pt-1">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {/* `+` Add File / Folder Path Button */}
            <button
              type="button"
              disabled={(disabled && !(streaming && allowSendWhileStreaming)) || uploading}
              onClick={async () => {
                if (window.TedcubNativeShell?.pickLocalPaths) {
                  const picked =
                    (await shellBridge.pickLocalPaths?.(
                      isZh
                        ? "选择文件、图片或文件夹（仅传本地路径，零上传）"
                        : "Select files, images, or folders (local path only)",
                    )) || [];
                  if (picked.length > 0) {
                    appendLocalPathItems(picked);
                  }
                  return;
                }
                fileInputRef.current?.click();
              }}
              title={
                isZh
                  ? "添加文件、图片或文件夹（支持拖入路径 / 粘贴截图）"
                  : "Attach files, images, or folders (drag & drop or paste)"
              }
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40"
            >
              {uploading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plus className="h-4 w-4" />
              )}
            </button>

            {/* Inline Modular Model Picker (Top: Enabled Modules -> Bottom: Models) */}
            {health && (
              <Popover.Root open={modelPickerOpen} onOpenChange={setModelPickerOpen}>
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    disabled={switchingModel}
                    title={
                      isZh
                        ? `当前模块：${providerShortLabel} · 模型：${
                            displayModelLabel !== displayModelId
                              ? `${displayModelLabel} (${displayModelId})`
                              : displayModelId
                          }${isHistoricalActiveModel ? "（历史配置）" : ""} · 点击随时切换`
                        : `Module: ${providerShortLabel} · Model: ${
                            displayModelLabel !== displayModelId
                              ? `${displayModelLabel} (${displayModelId})`
                              : displayModelId
                          }${isHistoricalActiveModel ? " (Saved)" : ""} · Click to switch`
                    }
                    className="inline-flex h-8 min-w-0 max-w-[260px] items-center gap-1.5 rounded-full px-2 text-[12px] font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                  >
                    {switchingModel ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
                        <ProviderLogo mode={effectiveMode} className="h-3.5 w-3.5 text-slate-700" />
                        <span
                          className={`absolute -right-0.5 -bottom-0.5 h-1.5 w-1.5 rounded-full ring-1 ring-white ${
                            effectiveMode === "demo" || (effectiveModuleState && !effectiveModuleState.available)
                              ? "bg-amber-400"
                              : "bg-emerald-500"
                          }`}
                        />
                      </span>
                    )}
                    <span className="truncate">{displayModelLabel}</span>
                    <ChevronDown className="h-3 w-3 shrink-0 opacity-65" />
                  </button>
                </Popover.Trigger>

                <Popover.Portal>
                  <Popover.Content
                    side="top"
                    align="start"
                    sideOffset={8}
                    className="z-50 w-72 rounded-2xl border border-slate-200/90 bg-white p-1.5 text-xs text-slate-700 shadow-2xl"
                  >
                    {/* Top: Enabled Module Switcher (shown cleanly when >= 2 modules enabled) */}
                    {hasMultipleModules ? (
                      <div className="mb-1.5 border-b border-slate-100 pb-1.5">
                        <div className="flex flex-wrap gap-1 px-1 pt-0.5">
                          {enabledModules.map((mod) => {
                            const modId = mod.id as LlmProviderMode;
                            const isViewing = modId === viewingModuleId;
                            const isCurrentActive = modId === effectiveMode;
                            const shortName = getProviderShortLabelForMode(modId, health, isZh);
                            const ch = health.llm.channelHealth?.[modId];
                            const healthDotClass =
                              ch?.circuitState === "cooling" || ch?.circuitState === "flaky"
                                ? "bg-amber-400"
                                : ch?.circuitState === "unavailable" || !mod.available
                                  ? "bg-rose-400"
                                  : isCurrentActive
                                    ? "bg-emerald-400"
                                    : isViewing
                                      ? "bg-white/60"
                                      : "bg-slate-400/70";
                            return (
                              <button
                                key={mod.id}
                                type="button"
                                title={ch ? (isZh ? ch.statusLabelZh : ch.statusLabelEn) : undefined}
                                onClick={() => setPickerModuleId(modId)}
                                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                                  isViewing
                                    ? "bg-slate-900 text-white shadow-2xs"
                                    : "bg-slate-100/80 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                                }`}
                              >
                                <span className={`h-1.5 w-1.5 rounded-full ${healthDotClass}`} />
                                <ProviderLogo mode={modId} className="h-3.5 w-3.5" />
                                <span>{shortName}</span>
                              </button>
                            );
                          })}
                        </div>
                        <div className="mt-1.5 flex items-center justify-between px-2 text-[10.5px] text-slate-400">
                          <span>
                            {viewingModuleId === "ninerouter" || viewingModuleId === "zengate"
                              ? isZh
                                ? "保底模型 · 免费即用"
                                : "Free fallback · Ready"
                              : viewingModuleId === "ollama"
                                ? isZh
                                  ? "离线模型 · 断网可用"
                                  : "Offline AI · Works offline"
                                : viewingModuleId === "openai-compatible"
                                  ? isZh
                                    ? `${viewingModuleShortLabel} · 独立 API`
                                    : `${viewingModuleShortLabel} · Custom API`
                                  : isZh
                                    ? `${viewingModuleShortLabel} · 外接 CLI`
                                    : `${viewingModuleShortLabel} · External CLI`}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span>
                              {isZh
                                ? `${viewingModuleModels.length} 个可用`
                                : `${viewingModuleModels.length} available`}
                            </span>
                            <button
                              type="button"
                              disabled={catalogLoading}
                              onClick={() => void loadLlmCatalog(true)}
                              aria-label={isZh ? "刷新模型列表" : "Refresh models"}
                              aria-busy={catalogLoading || undefined}
                              title={
                                catalogLoading
                                  ? isZh
                                    ? "正在刷新模型列表…"
                                    : "Refreshing models…"
                                  : isZh
                                    ? "刷新模型列表"
                                    : "Refresh models"
                              }
                              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900/20 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${catalogLoading ? "animate-spin" : ""}`}
                              />
                            </button>
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="mb-1 flex items-center justify-between border-b border-slate-100 px-2.5 py-1.5">
                        <span className="font-medium text-slate-500">
                          {viewingModuleShortLabel}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                            {isZh
                              ? `${viewingModuleModels.length} 个可用`
                              : `${viewingModuleModels.length} available`}
                          </span>
                          <button
                            type="button"
                            disabled={catalogLoading}
                            onClick={() => void loadLlmCatalog(true)}
                            aria-label={isZh ? "刷新模型列表" : "Refresh models"}
                            aria-busy={catalogLoading || undefined}
                            title={
                              catalogLoading
                                ? isZh
                                  ? "正在刷新模型列表…"
                                  : "Refreshing models…"
                                : isZh
                                  ? "刷新模型列表"
                                  : "Refresh models"
                            }
                            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900/20 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${catalogLoading ? "animate-spin" : ""}`}
                            />
                          </button>
                        </span>
                      </div>
                    )}

                    {/* Bottom: Model List for Selected Module */}
                    {catalogError && (
                      <div
                        role="alert"
                        className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-rose-200/80 bg-rose-50/80 px-2.5 py-1.5 text-[10.5px] leading-snug text-rose-700"
                      >
                        <span className="min-w-0 flex-1">
                          {isZh
                            ? "刷新模型失败，已保留当前列表"
                            : "Refresh failed; keeping previous list"}
                        </span>
                        <button
                          type="button"
                          disabled={catalogLoading}
                          onClick={() => void loadLlmCatalog(true)}
                          className="shrink-0 rounded-md border border-rose-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                        >
                          {isZh ? "重试" : "Retry"}
                        </button>
                      </div>
                    )}
                    {viewingModuleState && !viewingModuleState.available && (
                      <div className="mb-1.5 rounded-xl bg-amber-50 px-2.5 py-1.5 text-[10.5px] leading-snug text-amber-800">
                        {isZh
                          ? "该模块当前未就绪，发送消息时将自动切换保底通道代答。"
                          : "Module unavailable right now; sending will auto-route via fallback."}
                      </div>
                    )}
                    {/* Pinned Live Ollama Download Progress Card (always visible without scrolling) */}
                    {viewingModuleId === "ollama" && ollamaPullState && (
                      <div
                        className={`mb-1.5 rounded-xl border px-2.5 py-2 ${
                          ollamaPullState.error
                            ? "border-rose-200 bg-rose-50/80 text-rose-800"
                            : "border-sky-200 bg-sky-50/80 text-sky-900"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-semibold">
                            {!ollamaPullState.error && (
                              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-sky-600" />
                            )}
                            <span className="truncate">{ollamaPullState.model}</span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {!ollamaPullState.error && (
                              <span className="font-mono text-[10.5px] font-semibold text-sky-700">
                                {ollamaPullState.percent}%
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={handleCancelOllamaPull}
                              className="rounded px-1.5 py-0.5 text-[10px] font-medium text-slate-500 hover:bg-white/80 hover:text-slate-900"
                            >
                              {ollamaPullState.error
                                ? isZh
                                  ? "关闭"
                                  : "Dismiss"
                                : isZh
                                  ? "取消"
                                  : "Cancel"}
                            </button>
                          </div>
                        </div>
                        {!ollamaPullState.error ? (
                          <>
                            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-sky-100">
                              <div
                                className="h-full rounded-full bg-sky-500 transition-all duration-200"
                                style={{ width: `${Math.max(4, ollamaPullState.percent)}%` }}
                              />
                            </div>
                            <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-sky-700/90">
                              <span className="truncate">{ollamaPullState.status}</span>
                              {ollamaPullState.totalBytes ? (
                                <span className="shrink-0 font-mono">
                                  {formatBytes(ollamaPullState.completedBytes || 0)} /{" "}
                                  {formatBytes(ollamaPullState.totalBytes)}
                                </span>
                              ) : null}
                            </div>
                          </>
                        ) : (
                          <div className="mt-1 text-[10.5px] leading-snug">
                            {ollamaPullState.error}
                          </div>
                        )}
                      </div>
                    )}
                    <div className="max-h-60 space-y-0.5 overflow-y-auto">
                      {viewingModuleId === effectiveMode && isHistoricalActiveModel && (
                        <div
                          data-historical-model="true"
                          title={
                            isZh
                              ? `当前房间保留的历史模型配置：${displayModelId}（不在当前实时目录中）`
                              : `Saved historical model for this room: ${displayModelId} (not in current live catalog)`
                          }
                          className="mb-1 flex w-full items-center justify-between gap-2 rounded-xl border border-amber-200/70 bg-amber-50/60 px-2.5 py-1.5 text-left text-slate-700"
                        >
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                            {displayModelId}
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            <span className="rounded bg-amber-100/90 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-800">
                              {isZh ? "历史配置" : "Saved"}
                            </span>
                            <Check className="h-3.5 w-3.5 shrink-0 text-amber-800" />
                          </span>
                        </div>
                      )}
                      {viewingModuleModels.map((entry) => {
                        const m = entry.id;
                        const label = entry.label || m;
                        const hasDistinctLabel = label !== m;
                        const selected = viewingModuleId === effectiveMode && m === displayModelId;
                        const isOllamaCloud =
                          viewingModuleId === "ollama" && m.toLowerCase().endsWith(":cloud");
                        const titleParts = [hasDistinctLabel ? `${label} (${m})` : m];
                        if (entry.efforts.length > 0) {
                          titleParts.push(
                            isZh
                              ? `可选思考强度：${entry.efforts.join(" / ")}`
                              : `Effort levels: ${entry.efforts.join(" / ")}`,
                          );
                        }
                        return (
                          <button
                            key={`${viewingModuleId}:${m}`}
                            type="button"
                            data-model-id={m}
                            title={titleParts.join(" · ")}
                            onClick={() => void handlePickModel(entry, viewingModuleId)}
                            className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition ${
                              selected
                                ? "bg-slate-100 font-medium text-slate-900"
                                : "text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                            }`}
                          >
                            <span className="min-w-0 flex-1">
                              <span
                                className={`block truncate text-[11.5px] ${
                                  hasDistinctLabel ? "font-medium" : "font-mono"
                                }`}
                              >
                                {label}
                              </span>
                              {hasDistinctLabel && (
                                <span className="block truncate font-mono text-[10px] font-normal text-slate-400">
                                  {m}
                                </span>
                              )}
                            </span>
                            <span className="flex shrink-0 items-center gap-1">
                              {viewingModuleId === "ollama" && (
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[9.5px] font-medium ${
                                    isOllamaCloud
                                      ? "bg-sky-50 text-sky-700"
                                      : "bg-emerald-50 text-emerald-700"
                                  }`}
                                >
                                  {isOllamaCloud
                                    ? isZh
                                      ? "云端免费"
                                      : "Cloud"
                                    : isZh
                                      ? "本地"
                                      : "Local"}
                                </span>
                              )}
                              {selected && <Check className="h-3.5 w-3.5 shrink-0 text-slate-900" />}
                            </span>
                          </button>
                        );
                      })}

                      {viewingModuleModels.length === 0 && viewingModuleId !== "ollama" && (
                        <div className="px-2.5 py-2 text-[11px] text-slate-400">
                          {catalogLoading
                            ? isZh
                              ? "正在加载可用模型…"
                              : "Loading models…"
                            : isZh
                              ? "暂无可用模型，可点击右上角刷新重试。"
                              : "No available models. Click refresh to retry."}
                        </div>
                      )}

                      {/* Ollama Thin Bridge: empty hint + single-row native `ollama pull` */}
                      {viewingModuleId === "ollama" && (
                        <>
                          {viewingModuleModels.length === 0 && (
                            <div className="px-2.5 py-2 text-[11px] text-slate-400">
                              {isZh
                                ? "本机 Ollama 暂无已拉取模型，可在下方直接拉取。"
                                : "No models in Ollama yet — pull a tag below."}
                            </div>
                          )}

                          <div className="mt-1.5 border-t border-slate-100 px-1 pt-1.5">
                            <div className="flex items-center gap-1">
                              <input
                                type="text"
                                value={ollamaCustomModel}
                                onChange={(e) => setOllamaCustomModel(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    void handleStartOllamaPull(ollamaCustomModel);
                                  }
                                }}
                                disabled={Boolean(ollamaPullState && !ollamaPullState.error)}
                                placeholder={
                                  isZh ? "ollama pull 模型名，如 qwen3:8b" : "ollama pull tag, e.g. qwen3:8b"
                                }
                                className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50/70 px-2 py-1 font-mono text-[10.5px] text-slate-700 outline-none focus:border-sky-400 focus:bg-white"
                              />
                              <button
                                type="button"
                                disabled={
                                  !ollamaCustomModel.trim() ||
                                  Boolean(ollamaPullState && !ollamaPullState.error)
                                }
                                onClick={() => void handleStartOllamaPull(ollamaCustomModel)}
                                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-slate-900 px-2 py-1 text-[10.5px] font-medium text-white hover:bg-slate-800 disabled:opacity-40"
                              >
                                <Download className="h-3 w-3" />
                                <span>{isZh ? "拉取" : "Pull"}</span>
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                    </div>

                    {onOpenModelSettings && (
                      <>
                        <div className="my-1 border-t border-slate-100" />
                        <button
                          type="button"
                          onClick={() => {
                            setModelPickerOpen(false);
                            onOpenModelSettings();
                          }}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[11.5px] text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
                        >
                          <Settings2 className="h-3.5 w-3.5" />
                          <span>
                            {isZh ? "管理模型模块与上下文…" : "Manage modules & context…"}
                          </span>
                        </button>
                      </>
                    )}
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            )}

            {/* Thinking-effort pill (decoupled from the model pill; greyed when the model has no levels) */}
            {health && (
              <ComposerEffortPicker
                efforts={selection.entry?.efforts ?? []}
                value={selection.effort}
                defaultEffort={selection.entry?.defaultEffort ?? null}
                fallbackApplied={selection.effortFallback}
                switching={switchingEffort || switchingModel}
                modelLabel={displayModelLabel}
                isZh={isZh}
                onPick={handlePickEffort}
              />
            )}

            {/* Inline subscription quota bar / API balance badge for the current model */}
            {health && (
              <ComposerQuotaIndicator
                mode={effectiveMode}
                model={displayModelId}
                isZh={isZh}
                onOpenQuotaMonitor={onOpenQuotaMonitor}
              />
            )}

            {/* Inline 3-Level Permission Preset Switcher */}
            {health?.auth && onSelectAuthPreset && (
              <Popover.Root open={authPickerOpen} onOpenChange={setAuthPickerOpen}>
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    disabled={switchingAuth}
                    title={
                      isZh
                        ? `当前权限：${currentAuthMeta.titleZh}（${currentAuthMeta.descZh}）· 点击切换`
                        : `Permission: ${currentAuthMeta.titleEn} (${currentAuthMeta.descEn}) · Click to switch`
                    }
                    className={`inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition disabled:opacity-50 ${
                      currentAuthPreset === "full-auto"
                        ? "bg-amber-50/90 text-amber-700 hover:bg-amber-100/80"
                        : "text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                    }`}
                  >
                    {switchingAuth ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : currentAuthPreset === "full-auto" ? (
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                    ) : currentAuthPreset === "workspace" ? (
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    ) : (
                      <Shield className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    )}
                    <span className="whitespace-nowrap @max-[520px]:hidden">
                      {isZh ? currentAuthMeta.shortZh : currentAuthMeta.shortEn}
                    </span>
                    <ChevronDown className="h-3 w-3 shrink-0 opacity-65 @max-[480px]:hidden" />
                  </button>
                </Popover.Trigger>

                <Popover.Portal>
                  <Popover.Content
                    side="top"
                    align="start"
                    sideOffset={8}
                    className="z-50 w-72 rounded-2xl border border-slate-200/90 bg-white p-1.5 text-xs text-slate-700 shadow-2xl"
                  >
                    <div className="mb-1 flex items-center justify-between border-b border-slate-100 px-2.5 py-1.5">
                      <span className="font-medium text-slate-600">
                        {isZh ? "操作权限档位" : "Permission Level"}
                      </span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                        {currentRoomId
                          ? isZh
                            ? "仅本聊天生效"
                            : "This chat"
                          : isZh
                            ? "本聊天初始"
                            : "New chat"}
                      </span>
                    </div>

                    <div className="space-y-0.5">
                      {AUTH_PRESET_OPTIONS.map((opt) => {
                        const selected = opt.id === currentAuthPreset;
                        const isDefaultPreset = opt.id === defaultAuthPreset;
                        const badgeText = isDefaultPreset
                          ? isZh
                            ? "默认"
                            : "Default"
                          : isZh
                            ? opt.badgeZh === "默认"
                              ? undefined
                              : opt.badgeZh
                            : opt.badgeEn === "Default"
                              ? undefined
                              : opt.badgeEn;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => void handlePickAuthPreset(opt.id)}
                            className={`flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition ${
                              selected
                                ? "bg-slate-100 text-slate-900"
                                : "text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                            }`}
                          >
                            <span className="mt-0.5 shrink-0">
                              {opt.id === "full-auto" ? (
                                <ShieldAlert className="h-3.5 w-3.5 text-amber-600" />
                              ) : opt.id === "workspace" ? (
                                <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                              ) : (
                                <Shield className="h-3.5 w-3.5 text-slate-500" />
                              )}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="text-[11.5px] font-medium">
                                  {isZh ? opt.titleZh : opt.titleEn}
                                </span>
                                {badgeText && (
                                  <span className="rounded bg-slate-200/70 px-1.5 py-0.5 text-[9.5px] font-medium text-slate-600">
                                    {badgeText}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 text-[10.5px] leading-snug text-slate-400">
                                {isZh ? opt.descZh : opt.descEn}
                              </div>
                            </div>
                            {selected && (
                              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-900" />
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {currentRoomId && (
                      <div className="mx-1.5 mt-1 rounded-lg bg-slate-50 px-2 py-1 text-[10px] text-slate-500">
                        {roomCustomRuleCount > 0
                          ? isZh
                            ? `已记忆 ${roomCustomRuleCount} 项本聊天规则 · 状态联动${roomAuthState?.autoBindFocusDir === false ? "关闭" : "开启"}`
                            : `${roomCustomRuleCount} chat rule(s) saved · State link ${roomAuthState?.autoBindFocusDir === false ? "off" : "on"}`
                          : isZh
                            ? `状态联动${roomAuthState?.autoBindFocusDir === false ? "关闭" : "开启"}：自动跟随本聊天聚焦目录`
                            : `State-linked: auto-follows this chat's focused folder`}
                      </div>
                    )}

                    {onOpenAuthSettings && (
                      <>
                        <div className="my-1 border-t border-slate-100" />
                        <button
                          type="button"
                          onClick={() => {
                            setAuthPickerOpen(false);
                            onOpenAuthSettings();
                          }}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[11.5px] text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
                        >
                          <Settings2 className="h-3.5 w-3.5" />
                          <span>
                            {currentRoomId
                              ? isZh
                                ? "本聊天权限细则与目录…"
                                : "Chat permissions & folders…"
                              : isZh
                                ? "修改新建对话默认权限…"
                                : "Change default for new chats…"}
                          </span>
                        </button>
                      </>
                    )}
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            )}

            {/* Background Ollama download mini status pill when popover is closed */}
            {ollamaPullState && !ollamaPullState.error && !modelPickerOpen && (
              <button
                type="button"
                onClick={() => {
                  setPickerModuleId("ollama");
                  setModelPickerOpen(true);
                }}
                title={isZh ? "点击查看 Ollama 本地模型下载进度" : "View Ollama model download progress"}
                className="inline-flex max-w-[168px] items-center gap-1.5 rounded-full border border-sky-200 bg-sky-50 px-2 py-1 text-[11px] font-medium text-sky-700 transition hover:bg-sky-100"
              >
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-sky-600" />
                <span className="truncate font-mono">{ollamaPullState.model}</span>
                <span className="shrink-0 font-mono text-[10px]">{ollamaPullState.percent}%</span>
              </button>
            )}
          </div>

          {/* Right: Send / Stop Button (morphs to Append-Send when typing mid-flight!) */}
          <div className="flex shrink-0 items-center gap-1.5">
            {currentRoomId && (
              <ComposerContextMeter
                telemetry={contextTelemetry}
                isZh={isZh}
                onForceRollover={onForceRollover}
                onOpenTokenOptimization={onOpenTokenOptimization}
              />
            )}
            {isMidFlightAppendReady ? (
              <button
                type="button"
                disabled={!canSend}
                onClick={() => {
                  setActiveCaret(null);
                  onSubmit();
                }}
                title={
                  language === "en"
                    ? "Send follow-up into current task (Enter · Esc to stop)"
                    : isZh
                      ? "发送追问，合并到当前任务继续 (Enter · 按 Esc 停止)"
                      : "Send follow-up to steer current task (Enter · Esc to stop)"
                }
                className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-full bg-blue-600 px-3 text-xs font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <ArrowUp className="h-3.5 w-3.5" />
                <span>{language === "en" ? "Send" : "发送"}</span>
              </button>
            ) : streaming && onStop ? (
              <button
                type="button"
                disabled={stopping}
                onClick={onStop}
                title={
                  language === "en"
                    ? stopping
                      ? "Stopping…"
                      : "Stop generation (Esc)"
                    : stopping
                      ? isZh
                        ? "正在停止…"
                        : "Stopping…"
                      : isZh
                        ? "停止生成 (Esc)"
                        : "Stop (Esc)"
                }
                className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-full bg-rose-600 px-3 text-xs font-medium text-white shadow-xs transition hover:bg-rose-700 disabled:cursor-wait disabled:opacity-70"
              >
                {stopping ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-2.5 w-2.5 fill-current" />
                )}
                <span>
                  {language === "en"
                    ? stopping
                      ? "Stopping"
                      : "Stop"
                    : stopping
                      ? isZh
                        ? "停止中"
                        : "Stopping"
                      : isZh
                        ? "停止"
                        : "Stop"}
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!canSend}
                onClick={() => {
                  setActiveCaret(null);
                  onSubmit();
                }}
                title={isZh ? "发送 (Enter)" : "Send (Enter)"}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-900 text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
