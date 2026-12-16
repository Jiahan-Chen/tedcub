import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlarmClock,
  Clock,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  GitBranch,
  Globe,
  LayoutGrid,
  Maximize2,
  Minimize2,
  PanelRight,
  Plus,
  Puzzle,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Workflow,
  X,
} from "lucide-react";
import type { RightPaneRecentItem, RightPaneTab } from "../plugins/right-pane-tabs";
import type { RoomMediaItem } from "../plugins/artifact-extractor";
import { useAppPreferences } from "../preferences";
import { handleFramelessTopbarMouseDown } from "../shell-bridge";
import { FileFormatIcon } from "../utils/file-link";
import { ArtifactTabContent } from "./ArtifactPreviewDrawer";

export interface SuggestedArtifactItem {
  path: string;
  label: string;
}

export interface RightPaneQuickPanelItem {
  pluginId: string;
  title: string;
  subtitle: string;
  badge?: string;
}

function inferIcon(targetPath?: string, pluginId?: string) {
  if (pluginId === "chat-info") {
    return <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-slate-600" />;
  }
  if (pluginId === "squad-board") {
    return <GitBranch className="h-3.5 w-3.5 shrink-0 text-indigo-600" />;
  }
  if (pluginId === "workflow-board") {
    return <Workflow className="h-3.5 w-3.5 shrink-0 text-emerald-600" />;
  }
  if (pluginId === "scheduler") {
    return <AlarmClock className="h-3.5 w-3.5 shrink-0 text-amber-600" />;
  }
  if (pluginId === "ios-simulator") {
    return <Smartphone className="h-3.5 w-3.5 shrink-0 text-sky-600" />;
  }
  if (pluginId && pluginId !== "artifact-preview") {
    return <Puzzle className="h-3.5 w-3.5 shrink-0 text-indigo-500" />;
  }
  return <FileFormatIcon pathOrName={targetPath || ""} className="h-3.5 w-3.5 shrink-0" />;
}

function shortenPath(raw?: string): string {
  if (!raw) return "";
  const clean = raw.replace(/^\/Users\/[^/]+/, "~");
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return clean;
  return `${parts[0]}/…/${parts.slice(-2, -1)[0]}`;
}

function formatRelativeTime(ts?: number, isEn = false): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return isEn ? "Just now" : "刚刚";
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return isEn ? `${mins}m ago` : `${mins} 分钟前`;
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return isEn ? `${hrs}h ago` : `${hrs} 小时前`;
  }
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/**
 * Browser-Style Unified Right Pane Host
 *
 * - Opened and closed via the top-right sidebar toggle button (single canonical toggle).
 * - Home / New-Tab view (`+` or 0 open tabs) displays:
 *   1. Top pinned Tools & Plugins strip (Chat Details, Task Map, future plugins)
 *   2. Recently Opened Files
 *   3. Files mentioned in the current chat
 * - Every tool or file opens as a clean browser-like tab in the top tab strip.
 */
export const RightPaneHost = React.memo(function RightPaneHost({
  tabs,
  activeTabId,
  recentItems,
  roomSuggestions,
  roomMediaItems = [],
  quickPanels = [],
  width,
  expanded = false,
  hibernateHeavyContent = false,
  revealSeq = 0,
  headerRightOffset = 0,
  headerRightAnimate = false,
  onSelectTab,
  onCloseTab,
  onOpenArtifact,
  onReplaceArtifactTab,
  onOpenPluginTab,
  renderPluginTab,
  onRemoveRecent,
  onToggleExpand,
  onToggleRightPane,
}: {
  tabs: RightPaneTab[];
  activeTabId: string | null;
  recentItems: RightPaneRecentItem[];
  roomSuggestions: SuggestedArtifactItem[];
  roomMediaItems?: RoomMediaItem[];
  quickPanels?: RightPaneQuickPanelItem[];
  width?: number;
  expanded?: boolean;
  /** When right pane stays hidden past idle threshold, unmount heavy file preview body (PDF/video/image/xlsx) to free memory while keeping the lightweight shell warm */
  hibernateHeavyContent?: boolean;
  /** Incremented by external launchers to dismiss Workspace home overlay and reveal the target tab */
  revealSeq?: number;
  /** Counter-translation keeping top-right controls pinned during pure-GPU fullscreen slide */
  headerRightOffset?: string | number;
  headerRightAnimate?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenArtifact: (path: string, label?: string) => void;
  onReplaceArtifactTab?: (tabId: string, nextPath: string, nextLabel?: string) => void;
  onOpenPluginTab?: (pluginId: string) => void;
  renderPluginTab?: (tab: RightPaneTab) => React.ReactNode;
  onRemoveRecent?: (id: string) => void;
  onToggleExpand?: () => void;
  onToggleRightPane?: () => void;
}) {
  const { language, t } = useAppPreferences();
  const isEn = language === "en";
  const [showHomeOverlay, setShowHomeOverlay] = useState(false);
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const tabItemRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const prevTabCountRef = useRef<number>(tabs.length);

  // Whenever an external trigger activates, opens, or re-focuses a tab, automatically reveal the tab
  useEffect(() => {
    setShowHomeOverlay(false);
  }, [activeTabId, tabs.length, revealSeq]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0] || null,
    [tabs, activeTabId],
  );

  // Keep the active (and newly opened rightmost) tab aligned cleanly into view so users never need to drag horizontally
  useEffect(() => {
    const container = tabListRef.current;
    if (!container || tabs.length === 0) {
      prevTabCountRef.current = tabs.length;
      return;
    }
    const tabAdded = tabs.length > prevTabCountRef.current;
    prevTabCountRef.current = tabs.length;

    const targetId = activeTab?.id;
    const isRightmostActive = Boolean(targetId && tabs[tabs.length - 1]?.id === targetId);

    const frameId = window.requestAnimationFrame(() => {
      const el = tabListRef.current;
      if (!el) return;
      if (tabAdded || isRightmostActive) {
        el.scrollTo({ left: el.scrollWidth, behavior: "smooth" });
        return;
      }
      const tabNode = targetId ? tabItemRefs.current[targetId] : null;
      if (tabNode) {
        tabNode.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [activeTab?.id, tabs]);

  const isHomeViewActive = tabs.length === 0 || showHomeOverlay;

  // Keep Recent Files strictly focused on files/artifacts (tools live pinned at the top!)
  const topRecent = useMemo(
    () => recentItems.filter((r) => r.kind === "artifact" && Boolean(r.targetPath)).slice(0, 6),
    [recentItems],
  );
  const dedupedSuggestions = useMemo(() => {
    const recentPaths = new Set(topRecent.map((r) => r.targetPath).filter(Boolean));
    return roomSuggestions.filter((s) => !recentPaths.has(s.path)).slice(0, 5);
  }, [roomSuggestions, topRecent]);

  const handleOpenFromList = (path: string, label?: string) => {
    setShowHomeOverlay(false);
    onOpenArtifact(path, label);
  };

  return (
    <aside
      style={!expanded && width ? { width: `${width}px` } : undefined}
      className={`flex h-full min-w-0 flex-col overflow-hidden bg-white ${
        expanded ? "w-full flex-1" : width ? "shrink-0" : "w-full flex-1"
      }`}
    >
      {/* Browser-Style Seamless 52px Top Tab Bar (Chrome-style active tab + single aligned icon/label row) */}
      <div
        onMouseDown={handleFramelessTopbarMouseDown}
        className="relative flex h-[52px] shrink-0 select-none items-center justify-between gap-1.5 bg-slate-100/75 pl-2.5 pr-3"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 z-0 border-b border-slate-200/75"
        />
        <div className="relative z-10 flex h-full min-w-0 flex-1 items-end gap-1.5">
          <div
            ref={tabListRef}
            role="tablist"
            data-no-scrollbar="true"
            aria-label={isEn ? "Right pane tabs" : "右侧栏标签页"}
            onWheel={(e) => {
              const el = tabListRef.current;
              if (!el || el.scrollWidth <= el.clientWidth) return;
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                el.scrollLeft += e.deltaY;
              }
            }}
            className="flex h-full min-w-0 items-end gap-1 overflow-x-auto px-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {tabs.length === 0 ? (
              <div className="flex h-[40px] max-w-[160px] shrink-0 items-center gap-1.5 rounded-t-[10px] border-x border-t border-slate-200/85 bg-white px-3 pb-[11px] text-[12px] font-medium text-slate-800 shadow-[0_-1px_2px_rgba(15,23,42,0.03)]">
                <LayoutGrid className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                <span className="truncate">{isEn ? "Workspace" : "工作台"}</span>
              </div>
            ) : (
              tabs.map((tab) => {
                const isActive = !showHomeOverlay && activeTab?.id === tab.id;
                return (
                  <div
                    key={tab.id}
                    ref={(node) => {
                      tabItemRefs.current[tab.id] = node;
                    }}
                    title={tab.subtitle || tab.title}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }
                    }}
                    className={`group relative flex min-w-[78px] max-w-[168px] shrink-0 items-center rounded-t-[10px] border-x border-t pr-1 text-[12px] transition ${
                      isActive
                        ? "z-10 h-[40px] border-slate-200/85 bg-white pb-[11px] font-medium text-slate-900 shadow-[0_-1px_2px_rgba(15,23,42,0.04)]"
                        : "mb-px h-[39px] border-transparent pb-[10px] text-slate-500 hover:bg-white/60 hover:text-slate-800"
                    }`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => {
                        setShowHomeOverlay(false);
                        onSelectTab(tab.id);
                      }}
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-2.5 pr-1 text-left outline-none"
                    >
                      {inferIcon(tab.targetPath, tab.pluginId)}
                      <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                      title={isEn ? `Close ${tab.title}` : `关闭 ${tab.title}`}
                      aria-label={isEn ? `Close tab ${tab.title}` : `关闭标签 ${tab.title}`}
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-slate-400 transition hover:bg-slate-200/80 hover:text-slate-800 ${
                        isActive ? "opacity-80 hover:opacity-100" : "opacity-0 group-hover:opacity-100 focus:opacity-100"
                      }`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Pinned `+` New Tab / Tools & Recent Launcher (sits cleanly beside tabs at the exact button centerline) */}
          {tabs.length > 0 && (
            <div className="flex h-[52px] shrink-0 items-center">
              <button
                type="button"
                onClick={() => setShowHomeOverlay((v) => !v)}
                title={
                  showHomeOverlay
                    ? isEn
                      ? "Back to active tab"
                      : "返回当前标签"
                    : isEn
                      ? "New tab · Tools & Recent"
                      : "新标签 · 常用工具与最近文件"
                }
                aria-label={isEn ? "New tab" : "打开新标签"}
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition ${
                  showHomeOverlay
                    ? "bg-white text-slate-900 shadow-2xs ring-1 ring-slate-200/80"
                    : "text-slate-500 hover:bg-white/80 hover:text-slate-900"
                }`}
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Right: Expand / Restore + Top-Right Sidebar Toggle (counter-translates during GPU fullscreen slide) */}
        <div
          style={
            (headerRightOffset !== 0 &&
              headerRightOffset !== "0" &&
              headerRightOffset !== "0px") ||
            headerRightAnimate
              ? {
                  transform: `translate3d(${
                    typeof headerRightOffset === "number"
                      ? `${headerRightOffset}px`
                      : headerRightOffset
                  }, 0, 0)`,
                }
              : undefined
          }
          className={`tedcub-pane-header-pin relative z-20 flex h-[52px] shrink-0 items-center gap-1 ${
            headerRightAnimate ? "tedcub-pane-header-pin--animating" : ""
          }`}
        >
          {onToggleExpand && (
            <button
              type="button"
              onClick={onToggleExpand}
              title={
                expanded
                  ? isEn
                    ? "Restore split view"
                    : "还原分栏预览"
                  : isEn
                    ? "Expand full width"
                    : "全幅展开"
              }
              aria-label={expanded ? (isEn ? "Restore" : "还原") : isEn ? "Expand" : "全幅展开"}
              className={`flex h-7 w-7 items-center justify-center rounded-lg transition ${
                expanded
                  ? "bg-white text-slate-900 shadow-2xs ring-1 ring-slate-200/80"
                  : "text-slate-500 hover:bg-white/80 hover:text-slate-900"
              }`}
            >
              {expanded ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>
          )}
          {onToggleRightPane && (
            <button
              type="button"
              onClick={onToggleRightPane}
              title={t("chat.closeRightPane")}
              aria-label={t("chat.closeRightPane")}
              aria-pressed={true}
              className="flex h-7 w-7 items-center justify-center rounded-lg bg-white text-slate-900 shadow-2xs ring-1 ring-slate-200/80 transition hover:bg-slate-50"
            >
              <PanelRight className="h-[15px] w-[15px]" />
            </button>
          )}
        </div>
      </div>

      {/* Main Content Slot: Unified Tools + Recent Home OR Active Browser Tab */}
      {isHomeViewActive ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-[#fafbfc] px-4 py-5">
          <div className="mx-auto flex min-h-[calc(100%+1px)] w-full max-w-md shrink-0 flex-col gap-5">
            {/* 1. Pinned Top Tools / Plugins Launcher Strip */}
            {quickPanels.length > 0 && onOpenPluginTab && (
              <section>
                <div className="mb-2.5 flex items-center justify-between px-1">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-700">
                    <LayoutGrid className="h-3.5 w-3.5 text-slate-400" />
                    <span>{isEn ? "Tools & Plugins" : "常用工具"}</span>
                  </div>
                  {tabs.length > 0 && showHomeOverlay && (
                    <button
                      type="button"
                      onClick={() => setShowHomeOverlay(false)}
                      className="text-[11px] text-slate-400 transition hover:text-slate-700"
                    >
                      {isEn ? "Back" : "返回标签"}
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {quickPanels.map((panel, idx) => {
                    const spanFull = quickPanels.length % 2 === 1 && idx === quickPanels.length - 1;
                    return (
                      <button
                        key={panel.pluginId}
                        type="button"
                        onClick={() => {
                          setShowHomeOverlay(false);
                          onOpenPluginTab(panel.pluginId);
                        }}
                        className={`flex items-center gap-2.5 rounded-xl border border-slate-200/80 bg-white px-3 py-2.5 text-left transition hover:border-slate-300 hover:shadow-[0_2px_8px_rgba(15,23,42,0.04)] ${
                          spanFull ? "col-span-2" : ""
                        }`}
                      >
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-50 ring-1 ring-slate-200/70">
                          {inferIcon(undefined, panel.pluginId)}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[12.5px] font-medium text-slate-800">
                              {panel.title}
                            </span>
                            {panel.badge && (
                              <span className="shrink-0 rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200/70">
                                {panel.badge}
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[10.5px] text-slate-400">
                            {panel.subtitle}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* 2. Recently Opened Files */}
            <section>
              <div className="mb-2.5 flex items-center justify-between px-1">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-700">
                  <Clock className="h-3.5 w-3.5 text-slate-400" />
                  <span>{isEn ? "Recent Files" : "最近打开的文件"}</span>
                </div>
              </div>

              {topRecent.length > 0 ? (
                <div className="space-y-1.5">
                  {topRecent.map((item) => (
                    <div
                      key={item.id}
                      onClick={() => {
                        if (item.targetPath) {
                          handleOpenFromList(item.targetPath, item.title);
                        }
                      }}
                      className="group flex cursor-pointer items-center gap-2.5 rounded-xl border border-slate-200/75 bg-white px-3 py-2.5 transition hover:border-slate-300 hover:shadow-[0_2px_8px_rgba(15,23,42,0.04)]"
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-50 ring-1 ring-slate-200/70">
                        {inferIcon(item.targetPath, item.pluginId)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-slate-800">
                          {item.title}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                          <span className="truncate">
                            {shortenPath(item.subtitle || item.targetPath)}
                          </span>
                          {item.lastOpenedAt && (
                            <>
                              <span>·</span>
                              <span className="shrink-0">
                                {formatRelativeTime(item.lastOpenedAt, isEn)}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                      {onRemoveRecent && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveRecent(item.id);
                          }}
                          title={isEn ? "Remove from recent" : "从最近列表移除"}
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-300 opacity-0 transition hover:bg-slate-100 hover:text-slate-600 group-hover:opacity-100"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-slate-200 bg-white/70 px-4 py-6 text-center text-[12px] text-slate-400">
                  {isEn
                    ? "No recent files yet. Click any file in chat to open it as a tab here."
                    : "暂无最近打开的文件，点击对话中的文件即可在此以标签页打开"}
                </div>
              )}
            </section>

            {/* 3. Files in Current Chat */}
            {dedupedSuggestions.length > 0 && (
              <section>
                <div className="mb-2.5 flex items-center gap-1.5 px-1 text-[12px] font-semibold text-slate-700">
                  <Sparkles className="h-3.5 w-3.5 text-slate-400" />
                  <span>{isEn ? "Files in This Chat" : "当前对话文件"}</span>
                </div>
                <div className="space-y-1.5">
                  {dedupedSuggestions.map((item) => (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => handleOpenFromList(item.path, item.label)}
                      className="flex w-full items-center gap-2.5 rounded-xl border border-slate-200/75 bg-white px-3 py-2 text-left transition hover:border-slate-300 hover:shadow-[0_2px_8px_rgba(15,23,42,0.04)]"
                    >
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-50 ring-1 ring-slate-200/70">
                        {inferIcon(item.path, "artifact-preview")}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium text-slate-800">
                          {item.label}
                        </div>
                        <div className="truncate text-[10.5px] text-slate-400">
                          {shortenPath(item.path)}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      ) : activeTab ? (
        activeTab.pluginId === "artifact-preview" && activeTab.targetPath ? (
          hibernateHeavyContent ? (
            <div className="min-h-0 flex-1 bg-white" aria-hidden="true" />
          ) : (
            <ArtifactTabContent
              key="artifact-preview-host"
              targetPath={activeTab.targetPath}
              expanded={expanded}
              onOpenArtifact={onOpenArtifact}
              roomMediaItems={roomMediaItems}
              onNavigateMedia={
                onReplaceArtifactTab
                  ? (nextPath, nextLabel) => onReplaceArtifactTab(activeTab.id, nextPath, nextLabel)
                  : undefined
              }
            />
          )
        ) : renderPluginTab ? (
          <React.Fragment key={activeTab.id}>{renderPluginTab(activeTab)}</React.Fragment>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-slate-400">
            <Puzzle className="h-6 w-6 text-slate-300" />
            <div>{activeTab.title}</div>
          </div>
        )
      ) : null}
    </aside>
  );
});
