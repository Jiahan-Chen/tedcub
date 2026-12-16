import React, { useState } from "react";
import { Menu, PanelLeft, PanelRight } from "lucide-react";
import type {
  ChatAttachment,
  HealthInfo,
  LlmProviderMode,
  PermissionProfilePreset,
  SopHubSnapshot,
  VirtualRoom,
} from "../api";
import { useAppPreferences } from "../preferences";
import { handleFramelessTopbarMouseDown } from "../shell-bridge";
import { AutoBootstrapPanel } from "./AutoBootstrapPanel";
import { ChatComposer } from "./ChatComposer";
import { TedcubLogo } from "./TedcubLogo";

const EMPTY_ROOMS: VirtualRoom[] = [];
const EMPTY_STRING_LIST: string[] = [];

export function DraftStage({
  inputText,
  attachments,
  sending,
  stopping = false,
  hub,
  health = null,
  rooms = EMPTY_ROOMS,
  runningRoomIds = EMPTY_STRING_LIST,
  enableMentions = true,
  onInputChange,
  onAttachmentsChange,
  onSend,
  onStop,
  onRequestStopByEsc,
  onSelectModel,
  onOpenModelSettings,
  onOpenQuotaMonitor,
  draftAuthPreset = null,
  onSelectAuthPreset,
  onOpenAuthSettings,
  onToggleMobileSidebar,
  mobileAlertTone = null,
  leftSidebarCollapsed = false,
  onExpandLeftSidebar,
  rightPaneOpen = false,
  onToggleRightPane,
  onOpenArtifact,
  notices = [],
  onNotice,
  onRefreshHealth,
}: {
  inputText: string;
  attachments: ChatAttachment[];
  sending: boolean;
  stopping?: boolean;
  hub: SopHubSnapshot | null;
  health?: HealthInfo | null;
  rooms?: VirtualRoom[];
  runningRoomIds?: string[];
  enableMentions?: boolean;
  onInputChange: (val: string) => void;
  onAttachmentsChange: (
    next: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[]),
    targetRoomKey?: string,
  ) => void;
  onSend: (overrideText?: string) => void;
  onStop?: () => void;
  onRequestStopByEsc?: () => void;
  onSelectModel?: (
    modelId: string,
    mode?: LlmProviderMode,
    effort?: string | null,
  ) => Promise<void> | void;
  onOpenModelSettings?: () => void;
  onOpenQuotaMonitor?: () => void;
  draftAuthPreset?: PermissionProfilePreset | null;
  onSelectAuthPreset?: (preset: PermissionProfilePreset) => Promise<void> | void;
  onOpenAuthSettings?: () => void;
  onToggleMobileSidebar: () => void;
  mobileAlertTone?: "attention" | "typing" | null;
  leftSidebarCollapsed?: boolean;
  onExpandLeftSidebar?: () => void;
  rightPaneOpen?: boolean;
  onToggleRightPane?: () => void;
  onOpenArtifact?: (path: string, label?: string) => void;
  notices?: string[];
  onNotice?: (message: string) => void;
  onRefreshHealth?: () => Promise<void> | void;
}) {
  const { t, language, setLanguage } = useAppPreferences();
  const [skipOnboarding, setSkipOnboarding] = useState(false);
  const [onboardingActive, setOnboardingActive] = useState(false);
  const quickStarters = [t("draft.starter1"), t("draft.starter2"), t("draft.starter3")];
  const needsAiSetup = Boolean(
    health && (health.llm.mode === "demo" || onboardingActive) && !skipOnboarding,
  );

  return (
    <div className="flex h-full w-full min-w-0 flex-col overflow-hidden bg-white">
      {/* Minimal Seamless Draggable Top Region */}
      <div
        onMouseDown={handleFramelessTopbarMouseDown}
        className="flex h-[52px] shrink-0 select-none items-center justify-between gap-2 pl-4 pr-3"
      >
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleMobileSidebar}
            title={t("chat.openMobileSidebar")}
            className="relative flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200/70 md:hidden"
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
              className="hidden h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 md:flex"
            >
              <PanelLeft className="h-[15px] w-[15px]" />
            </button>
          )}
        </div>

        {!rightPaneOpen && onToggleRightPane && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onToggleRightPane}
              title={t("chat.openRightPane")}
              aria-label={t("chat.openRightPane")}
              aria-pressed={false}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
            >
              <PanelRight className="h-[15px] w-[15px]" />
            </button>
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col items-center overflow-y-auto px-4 pt-2 pb-8 sm:px-6">
        {needsAiSetup ? (
          <div className="my-auto w-full max-w-2xl min-w-0 py-2">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 text-left">
                <div className="inline-flex shrink-0 overflow-hidden rounded-2xl shadow-sm ring-1 ring-slate-900/10">
                  <TedcubLogo className="h-11 w-11" title="Tedcub" />
                </div>
                <div>
                  <h1 className="text-base font-semibold tracking-tight text-slate-900">
                    {language === "en" ? "Welcome to Tedcub" : "欢迎使用 Tedcub"}
                  </h1>
                  <p className="text-[11.5px] text-slate-500">
                    {language === "en"
                      ? "One click to auto-detect local AI tools and activate the 2-tier free fallback chain."
                      : "点一次按钮，自动识别本机 AI 并打通双路免费保底通道，装完即用。"}
                  </p>
                </div>
              </div>
              <div
                role="group"
                aria-label="Language switch"
                className="inline-flex shrink-0 rounded-xl border border-slate-200 bg-slate-100/80 p-0.5 text-[11px] font-medium"
              >
                <button
                  type="button"
                  onClick={() => setLanguage("en")}
                  className={`rounded-lg px-2.5 py-1 transition ${
                    language === "en"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  EN
                </button>
                <button
                  type="button"
                  onClick={() => setLanguage("zh-CN")}
                  className={`rounded-lg px-2.5 py-1 transition ${
                    language === "zh-CN"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  中文
                </button>
              </div>
            </div>
            <AutoBootstrapPanel
              compact
              autoEnterOnDone
              onStart={() => setOnboardingActive(true)}
              onRefreshHealth={onRefreshHealth}
              onComplete={() => {
                setOnboardingActive(false);
                setSkipOnboarding(true);
                void onRefreshHealth?.();
              }}
              onOpenManualGuide={
                onOpenModelSettings
                  ? () => {
                      setOnboardingActive(false);
                      onOpenModelSettings();
                    }
                  : undefined
              }
              onSkip={() => {
                setOnboardingActive(false);
                setSkipOnboarding(true);
              }}
            />
            <div className="mt-3 flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 text-[11px] text-slate-400">
              <span>{language === "en" ? "Companion Mac tools:" : "同工作室 Mac 搭档："}</span>
              <a
                href={
                  language === "en"
                    ? "https://needlevox.hooosberg.com/?utm_source=tedcub&utm_medium=welcome"
                    : "https://needlevox.hooosberg.com/zh?utm_source=tedcub&utm_medium=welcome"
                }
                target="_blank"
                rel="noreferrer"
                className="font-medium text-slate-500 underline decoration-slate-300 underline-offset-2 transition hover:text-slate-700"
              >
                {language === "en" ? "NeedleVox (Offline Voice)" : "轻声说 NeedleVox（离线语音）"}
              </a>
              <span aria-hidden="true">·</span>
              <a
                href={
                  language === "en"
                    ? "https://leantake.hooosberg.com/?utm_source=tedcub&utm_medium=welcome"
                    : "https://leantake.hooosberg.com/zh?utm_source=tedcub&utm_medium=welcome"
                }
                target="_blank"
                rel="noreferrer"
                className="font-medium text-slate-500 underline decoration-slate-300 underline-offset-2 transition hover:text-slate-700"
              >
                {language === "en" ? "LeanTake (4.6 MB Recorder)" : "恰录 LeanTake（极简录屏）"}
              </a>
            </div>
          </div>
        ) : (
        <div className="my-auto w-full max-w-3xl min-w-0">
          <div className="mb-7 text-center">
            <div className="mx-auto mb-3.5 inline-flex overflow-hidden rounded-2xl shadow-md ring-1 ring-slate-900/10">
              <TedcubLogo className="h-16 w-16" title="Tedcub" />
            </div>
            <h1 className="text-xl font-semibold tracking-tight text-slate-900">
              Tedcub
            </h1>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
              {t("draft.subtitle")}
            </p>
          </div>

          {notices.length > 0 && (
            <div className="mb-3 flex flex-col items-center gap-1.5">
              {notices.map((notice, idx) => (
                <div
                  key={`${idx}_${notice}`}
                  className="max-w-xl rounded-2xl bg-slate-200/60 px-3.5 py-1.5 text-center text-[11.5px] leading-relaxed text-slate-500 break-words"
                >
                  {notice}
                </div>
              ))}
            </div>
          )}

          <ChatComposer
            value={inputText}
            attachments={attachments}
            disabled={sending}
            streaming={sending}
            stopping={stopping}
            hub={hub}
            health={health}
            rooms={rooms}
            runningRoomIds={runningRoomIds}
            enableMentions={enableMentions}
            minRows={2}
            placeholder={t("draft.placeholder")}
            onChange={onInputChange}
            onAttachmentsChange={onAttachmentsChange}
            onSubmit={() => onSend()}
            onStop={onStop}
            onRequestStopByEsc={onRequestStopByEsc}
            onSelectModel={onSelectModel}
            onOpenModelSettings={onOpenModelSettings}
            onOpenQuotaMonitor={onOpenQuotaMonitor}
            draftAuthPreset={draftAuthPreset}
            onSelectAuthPreset={onSelectAuthPreset}
            onOpenAuthSettings={onOpenAuthSettings}
            onOpenArtifact={onOpenArtifact}
            onNotice={onNotice}
          />

          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {quickStarters.map((prompt) => (
              <button
                key={prompt}
                type="button"
                disabled={sending}
                onClick={() => onSend(prompt)}
                className="rounded-full border border-slate-200/80 bg-white/80 px-3 py-1.5 text-xs text-slate-600 transition hover:border-slate-300 hover:bg-white hover:text-slate-900 disabled:opacity-40"
              >
                {prompt}
              </button>
            ))}
          </div>
        </div>
        )}
      </div>
    </div>
  );
}
