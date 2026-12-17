import React from "react";
import { AlarmClock, Gauge, MessageCircle, Settings, Users, Wallet, Workflow } from "lucide-react";
import type { HealthInfo } from "../api";
import { useAppPreferences } from "../preferences";
import { useQuotaStore } from "../utils/quota-store";
import { quotaAlertLevel } from "../utils/quota-view";
import type { WorkflowRailIndicator } from "../utils/workflow-overview-model";
import type { ScheduleIndicatorState } from "../plugins/scheduler";
import type { RailSectionId } from "../workspace-state";

interface MobileNavDrawerProps {
  open: boolean;
  widthPx: number;
  activeRail: RailSectionId;
  attentionCount: number;
  typingCount: number;
  schedulerEnabled: boolean;
  schedulerActive: boolean;
  scheduleIndicator?: ScheduleIndicatorState | null;
  workflowIndicator?: WorkflowRailIndicator | null;
  hasAppUpdate: boolean;
  health: HealthInfo | null;
  onClose: () => void;
  onSelectRail: (rail: RailSectionId) => void;
  onOpenScheduler: () => void;
  onOpenSettings: () => void;
  children: React.ReactNode;
}

export function MobileNavDrawer({
  open,
  widthPx,
  activeRail,
  attentionCount,
  typingCount,
  schedulerEnabled,
  schedulerActive,
  scheduleIndicator,
  workflowIndicator,
  hasAppUpdate,
  health,
  onClose,
  onSelectRail,
  onOpenScheduler,
  onOpenSettings,
  children,
}: MobileNavDrawerProps) {
  const { t } = useAppPreferences();
  const quotaState = useQuotaStore(open);
  if (!open) return null;
  const quotaAlert = quotaState.snapshot ? quotaAlertLevel(quotaState.snapshot.items) : null;

  const isLive = Boolean(health?.llm.mode && health.llm.mode !== "demo");
  const scheduleDotTone = scheduleIndicator?.dotTone ?? null;
  const workflowDotTone = workflowIndicator?.tone ?? null;

  const tabBtnCls = (active: boolean) =>
    `relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 text-[10.5px] font-medium whitespace-nowrap transition ${
      active
        ? "bg-slate-900 text-white"
        : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
    }`;

  return (
    <div className="fixed inset-0 z-40 flex md:hidden">
      <div
        onClick={onClose}
        className="fixed inset-0 bg-slate-900/32"
        aria-hidden="true"
      />
      <div
        style={{ width: `${widthPx}px` }}
        className="tedcub-safe-top relative z-10 flex h-full max-w-[88vw] flex-col overflow-hidden bg-[#f5f7fa] shadow-2xl"
      >
        <div className="min-h-0 flex-1 overflow-hidden">{children}</div>

        {/* WeChat-style bottom tab bar inside mobile navigation drawer */}
        <nav
          aria-label="Mobile Navigation"
          className="flex shrink-0 items-center gap-1 border-t border-slate-200/80 bg-white/95 px-2 pt-1.5 pb-[calc(0.375rem+env(safe-area-inset-bottom,0px))] backdrop-blur-md"
        >
          <button
            type="button"
            onClick={() => onSelectRail("chats")}
            className={tabBtnCls(activeRail === "chats" && !schedulerActive)}
          >
            <span className="relative">
              <MessageCircle className="h-[18px] w-[18px]" />
              {attentionCount > 0 ? (
                <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-orange-500 ring-2 ring-white" />
              ) : typingCount > 0 ? (
                <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-white" />
              ) : null}
            </span>
            <span>{t("rail.chats")}</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectRail("contacts")}
            className={tabBtnCls(activeRail === "contacts" && !schedulerActive)}
          >
            <Users className="h-[18px] w-[18px]" />
            <span>{t("rail.contacts")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              onSelectRail("workflows");
              onClose();
            }}
            aria-label={t("rail.workflows")}
            className={tabBtnCls(activeRail === "workflows" && !schedulerActive)}
          >
            <span className="relative">
              <Workflow className="h-[18px] w-[18px]" />
              {workflowDotTone === "needs_human" ? (
                <span
                  data-workflow-dot="needs_human"
                  className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-white"
                />
              ) : workflowDotTone === "running" ? (
                <span
                  data-workflow-dot="running"
                  className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-sky-500 ring-2 ring-white"
                />
              ) : null}
            </span>
            <span>{t("rail.workflows.short")}</span>
          </button>

          {schedulerEnabled && (
            <button
              type="button"
              onClick={onOpenScheduler}
              className={tabBtnCls(schedulerActive)}
            >
              <span className="relative">
                <AlarmClock className="h-[18px] w-[18px]" />
                {scheduleDotTone === "expired_unread" ? (
                  <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-white" />
                ) : scheduleDotTone === "today" ? (
                  <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-white" />
                ) : null}
              </span>
              <span>{t("rail.schedules.short")}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              onSelectRail("token-opt");
              onClose();
            }}
            aria-label={t("rail.tokenOpt")}
            className={tabBtnCls(activeRail === "token-opt" && !schedulerActive)}
          >
            <Gauge className="h-[18px] w-[18px]" />
            <span>{t("rail.tokenOpt.short")}</span>
          </button>

          {!quotaState.unavailable && (
            <button
              type="button"
              onClick={() => {
                onSelectRail("quotas");
                onClose();
              }}
              aria-label={t("rail.quotas")}
              className={tabBtnCls(activeRail === "quotas" && !schedulerActive)}
            >
              <span className="relative">
                <Wallet className="h-[18px] w-[18px]" />
                {quotaAlert && (
                  <span
                    className={`absolute -right-1 -top-0.5 h-2 w-2 rounded-full ring-2 ring-white ${
                      quotaAlert === "exhausted" ? "bg-rose-500" : "bg-amber-500"
                    }`}
                  />
                )}
              </span>
              <span>{t("rail.quotas.short")}</span>
            </button>
          )}

          <button
            type="button"
            onClick={onOpenSettings}
            className={tabBtnCls(false)}
          >
            <span className="relative">
              <Settings className="h-[18px] w-[18px]" />
              {hasAppUpdate ? (
                <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-white" />
              ) : !isLive && health ? (
                <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-amber-400 ring-2 ring-white" />
              ) : null}
            </span>
            <span>{t("rail.settings")}</span>
          </button>
        </nav>
      </div>
    </div>
  );
}
