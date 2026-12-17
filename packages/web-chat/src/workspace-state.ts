/**
 * Layer 1 Workspace View State Persistence
 *
 * Persists the user's exact current screen (main stage, active room/segment or new-chat draft,
 * open overlays/sheets/dialogs, Settings tab + sub-tabs, and Right Pane workspace tabs) so that
 * refreshing the browser or WKWebView always lands right back on the user's last view instead of
 * forcing a fixed room or resetting open panels.
 *
 * Storage strategy:
 * - Writes to BOTH `sessionStorage` (tab-isolated) and `localStorage` (cross-restart).
 * - Reads `sessionStorage` first (so multiple browser tabs never overwrite each other on refresh),
 *   falling back to `localStorage` on fresh launch / app reopen.
 */

import type { SettingsTabId } from "./components/SettingsWindow";
import type { RightPaneTab } from "./plugins/right-pane-tabs";

export const WORKSPACE_STATE_STORAGE_KEY = "tedcub_workspace_state_v1";
export const LEGACY_LAST_ROOM_STORAGE_KEY = "chat_sop_last_active_room_id";

const MAX_PERSISTED_RIGHT_TABS = 20;

const VALID_SETTINGS_TABS: ReadonlySet<SettingsTabId> = new Set<SettingsTabId>([
  "general",
  "model",
  "capabilities",
  "permissions",
  "remote",
  "archive",
  "dashboard",
  "about",
]);

export type RailSectionId = "chats" | "contacts" | "workflows" | "token-opt" | "quotas";

export interface SelectedContactRef {
  kind: "persona" | "room";
  id: string;
}

export type PersistedStage =
  | { kind: "draft" }
  | {
      kind: "room";
      roomId: string;
      /** Only set when the user explicitly navigated to a non-latest historical segment */
      segmentId?: string;
      segmentTopic?: string;
    };

export interface SettingsSubTabState {
  dashboard: "overview" | "memory" | "kernel";
  sop: "hub" | "sop";
  plugins: "ui" | "pi";
  archive: "trash" | "dataset";
}

export interface PersistedWorkspaceState {
  version: 1;
  rail?: RailSectionId;
  selectedContact?: SelectedContactRef | null;
  stage: PersistedStage;
  settings: {
    open: boolean;
    tab: SettingsTabId;
    subTabs: SettingsSubTabState;
  };
  overlays: {
    infoSheet: boolean;
    summaryBaton: boolean;
    historySearch: boolean;
    profilePersonaId: string | null;
  };
  rightPane: {
    open: boolean;
    expanded: boolean;
    tabs: RightPaneTab[];
    activeTabId: string | null;
  };
}

export const DEFAULT_SETTINGS_SUB_TABS: SettingsSubTabState = {
  dashboard: "overview",
  sop: "hub",
  plugins: "ui",
  archive: "trash",
};

function sanitizeSettingsTab(value: unknown): SettingsTabId {
  if (value === "auth") return "permissions";
  if (value === "plugins") return "capabilities";
  if (value === "mobile" || value === "lan") return "remote";
  if (value === "diag" || value === "sop" || value === "trails") return "dashboard";
  if (typeof value === "string" && VALID_SETTINGS_TABS.has(value as SettingsTabId)) {
    return value as SettingsTabId;
  }
  return "general";
}

function sanitizeSubTabs(raw: unknown): SettingsSubTabState {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const dashboard =
    obj.dashboard === "memory" || obj.dashboard === "kernel" ? obj.dashboard : "overview";
  return {
    dashboard,
    sop: obj.sop === "sop" ? "sop" : "hub",
    plugins: obj.plugins === "pi" ? "pi" : "ui",
    archive: obj.archive === "dataset" ? "dataset" : "trash",
  };
}

function sanitizeRightPaneTabs(raw: unknown): RightPaneTab[] {
  if (!Array.isArray(raw)) return [];
  const valid: RightPaneTab[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id !== "string" ||
      !rec.id ||
      seen.has(rec.id) ||
      (rec.kind !== "artifact" && rec.kind !== "plugin") ||
      typeof rec.pluginId !== "string" ||
      typeof rec.title !== "string"
    ) {
      continue;
    }
    seen.add(rec.id);
    valid.push({
      id: rec.id,
      kind: rec.kind,
      pluginId: rec.pluginId,
      title: rec.title,
      subtitle: typeof rec.subtitle === "string" ? rec.subtitle : undefined,
      targetPath: typeof rec.targetPath === "string" ? rec.targetPath : undefined,
      openedAt: typeof rec.openedAt === "number" && Number.isFinite(rec.openedAt)
        ? rec.openedAt
        : Date.now(),
    });
    if (valid.length >= MAX_PERSISTED_RIGHT_TABS) break;
  }
  return valid;
}

function parseWorkspaceState(raw: string | null): PersistedWorkspaceState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;

    // Stage
    const rawStage = parsed.stage as Record<string, unknown> | undefined;
    let stage: PersistedStage;
    if (rawStage && rawStage.kind === "draft") {
      stage = { kind: "draft" };
    } else if (
      rawStage &&
      rawStage.kind === "room" &&
      typeof rawStage.roomId === "string" &&
      rawStage.roomId.trim()
    ) {
      stage = {
        kind: "room",
        roomId: rawStage.roomId.trim(),
        segmentId:
          typeof rawStage.segmentId === "string" && rawStage.segmentId.trim()
            ? rawStage.segmentId.trim()
            : undefined,
        segmentTopic:
          typeof rawStage.segmentTopic === "string" && rawStage.segmentTopic.trim()
            ? rawStage.segmentTopic.trim()
            : undefined,
      };
    } else {
      return null;
    }

    // Settings
    const rawSettings = (parsed.settings as Record<string, unknown> | undefined) ?? {};
    const settings = {
      open: Boolean(rawSettings.open),
      tab: sanitizeSettingsTab(rawSettings.tab),
      subTabs: sanitizeSubTabs(rawSettings.subTabs),
    };

    // Overlays
    const rawOverlays = (parsed.overlays as Record<string, unknown> | undefined) ?? {};
    const overlays = {
      infoSheet: Boolean(rawOverlays.infoSheet),
      summaryBaton: Boolean(rawOverlays.summaryBaton),
      historySearch: Boolean(rawOverlays.historySearch),
      profilePersonaId:
        typeof rawOverlays.profilePersonaId === "string" && rawOverlays.profilePersonaId.trim()
          ? rawOverlays.profilePersonaId.trim()
          : null,
    };

    // Right Pane
    const rawRightPane = (parsed.rightPane as Record<string, unknown> | undefined) ?? {};
    const tabs = sanitizeRightPaneTabs(rawRightPane.tabs);
    const rawActiveTabId =
      typeof rawRightPane.activeTabId === "string" ? rawRightPane.activeTabId : null;
    const activeTabId =
      rawActiveTabId && tabs.some((t) => t.id === rawActiveTabId)
        ? rawActiveTabId
        : tabs[0]?.id ?? null;
    const rightOpen = Boolean(rawRightPane.open);

    const rail: RailSectionId =
      parsed.rail === "contacts"
        ? "contacts"
        : parsed.rail === "workflows"
          ? "workflows"
          : parsed.rail === "token-opt"
            ? "token-opt"
            : parsed.rail === "quotas"
              ? "quotas"
              : "chats";
    const rawContact = parsed.selectedContact as Record<string, unknown> | null | undefined;
    const selectedContact: SelectedContactRef | null =
      rawContact &&
      typeof rawContact === "object" &&
      (rawContact.kind === "persona" || rawContact.kind === "room") &&
      typeof rawContact.id === "string" &&
      rawContact.id.trim()
        ? { kind: rawContact.kind, id: rawContact.id.trim() }
        : null;

    return {
      version: 1,
      rail,
      selectedContact,
      stage,
      settings,
      overlays,
      rightPane: {
        open: rightOpen,
        expanded: rightOpen && Boolean(rawRightPane.expanded),
        tabs,
        activeTabId,
      },
    };
  } catch {
    return null;
  }
}

export function loadPersistedWorkspaceState(): PersistedWorkspaceState | null {
  try {
    const fromSession = parseWorkspaceState(
      window.sessionStorage.getItem(WORKSPACE_STATE_STORAGE_KEY),
    );
    if (fromSession) return fromSession;
  } catch {
    // ignore storage errors
  }

  try {
    const fromLocal = parseWorkspaceState(
      window.localStorage.getItem(WORKSPACE_STATE_STORAGE_KEY),
    );
    if (fromLocal) return fromLocal;
  } catch {
    // ignore storage errors
  }

  return null;
}

export function savePersistedWorkspaceState(state: PersistedWorkspaceState): void {
  const payload = JSON.stringify({
    ...state,
    version: 1,
    rightPane: {
      ...state.rightPane,
      tabs: state.rightPane.tabs.slice(0, MAX_PERSISTED_RIGHT_TABS),
    },
  } satisfies PersistedWorkspaceState);

  try {
    window.sessionStorage.setItem(WORKSPACE_STATE_STORAGE_KEY, payload);
  } catch {
    // ignore storage quota / privacy mode errors
  }

  try {
    window.localStorage.setItem(WORKSPACE_STATE_STORAGE_KEY, payload);
    // Keep legacy key cleanly in sync (clear when in draft mode so old logic can never leak back)
    if (state.stage.kind === "room" && state.stage.roomId) {
      window.localStorage.setItem(LEGACY_LAST_ROOM_STORAGE_KEY, state.stage.roomId);
    } else {
      window.localStorage.removeItem(LEGACY_LAST_ROOM_STORAGE_KEY);
    }
  } catch {
    // ignore storage quota / privacy mode errors
  }
}
