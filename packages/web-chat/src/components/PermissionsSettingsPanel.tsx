import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Crown,
  Loader2,
  RefreshCw,
  Route,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import type {
  CreatedEmployeePresetPolicy,
  FixedRouteRule,
  ManagerDispatchMode,
  PermissionProfilePreset,
} from "@chat-sop/harness-auth";
import {
  api,
  type GovernanceWorkspaceConfig,
  type HealthInfo,
  type VirtualRoom,
} from "../api";
import { useAppPreferences } from "../preferences";
import { loadLlmCatalog, useLlmCatalog } from "../utils/llm-catalog-store";
import {
  buildDefaultLlmSelectState,
  decodeDefaultLlmValue,
  DEFAULT_GOVERNANCE_CONFIG,
  FOLLOW_GLOBAL_SELECT_VALUE,
  formatGovernanceErrorMessage,
  mergeGovernanceState,
  submitGovernancePatch,
} from "../utils/governance-default-llm";
import { MacOsPermissionsSection } from "./MacOsPermissionsSection";
import { PersonaAvatar } from "./PersonaAvatar";

interface ManagerGovernanceItem {
  roomId: string;
  name: string;
  role: string;
  avatar?: string;
  orchestrate: ManagerDispatchMode;
  dispatchesToday: number;
  dailyOverrideActive: boolean;
}

const DEFAULT_GOVERNANCE: GovernanceWorkspaceConfig = DEFAULT_GOVERNANCE_CONFIG;

/**
 * Mirrors FIXED_ROUTE_ANY_USER from @chat-sop/harness-auth (its runtime entry pulls in node:fs, so the
 * browser bundle only imports types). Valid only as a source: every user-tier room, incl. new project bots.
 */
const FIXED_ROUTE_ANY_USER = "*:user";

const DEFAULT_AUTH_OPTIONS: Array<{
  id: PermissionProfilePreset;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
}> = [
  {
    id: "readonly",
    titleZh: "只读观察",
    titleEn: "Read-Only",
    descZh: "仅分析 · 禁止改文件",
    descEn: "Read-only · No edits",
  },
  {
    id: "workspace",
    titleZh: "审批执行",
    titleEn: "Ask to Act",
    descZh: "改文件 / 命令先询问",
    descEn: "Edits & commands ask",
  },
  {
    id: "full-auto",
    titleZh: "全自动",
    titleEn: "Full Auto",
    descZh: "非高危免弹窗 · 保留红线",
    descEn: "Auto non-destructive",
  },
];

const BUDGET_PRESETS = [
  { value: 10, labelZh: "10 单", labelEn: "10 / day" },
  { value: 30, labelZh: "30 单（推荐）", labelEn: "30 (Rec)" },
  { value: 100, labelZh: "100 单", labelEn: "100 / day" },
  { value: 0, labelZh: "关闭 (0)", labelEn: "Off (0)" },
];

const EMPLOYEE_PRESET_OPTIONS: Array<{
  id: CreatedEmployeePresetPolicy;
  labelZh: string;
  labelEn: string;
}> = [
  { id: "inherit", labelZh: "跟随全局新建对话权限（默认）", labelEn: "Follow global new-chat default" },
  { id: "readonly", labelZh: "固定为：只读观察", labelEn: "Lock to: Read-Only" },
  { id: "workspace", labelZh: "固定为：审批执行", labelEn: "Lock to: Ask to Act" },
  { id: "full-auto", labelZh: "固定为：全自动", labelEn: "Lock to: Full Auto" },
];

export function PermissionsSettingsPanel({
  active = true,
  health = null,
  onPolicyUpdated,
  onRoomUpdated,
}: {
  active?: boolean;
  health?: HealthInfo | null;
  onPolicyUpdated?: () => void;
  onRoomUpdated?: (room: VirtualRoom) => void;
}) {
  const { language } = useAppPreferences();
  const isZh = language === "zh-CN";

  const [saving, setSaving] = useState(false);
  const [savingLlm, setSavingLlm] = useState(false);
  const [savedTip, setSavedTip] = useState<string | null>(null);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [governanceError, setGovernanceError] = useState<string | null>(null);
  const [lastFailedGovernancePatch, setLastFailedGovernancePatch] = useState<{
    patch: Partial<GovernanceWorkspaceConfig>;
    tip?: string;
  } | null>(null);
  const [llmSaveError, setLlmSaveError] = useState<string | null>(null);
  const [lastFailedLlmPatch, setLastFailedLlmPatch] = useState<{
    patch: Partial<GovernanceWorkspaceConfig>;
    tip?: string;
  } | null>(null);
  const [defaultPreset, setDefaultPreset] = useState<PermissionProfilePreset>(
    health?.auth?.defaultPreset || health?.auth?.preset || "readonly",
  );
  const [governance, setGovernance] = useState<GovernanceWorkspaceConfig>(() =>
    mergeGovernanceState(health?.auth?.governance, DEFAULT_GOVERNANCE),
  );
  const [budgetDraft, setBudgetDraft] = useState<string>(
    String(health?.auth?.governance?.dispatchDailyBudget ?? DEFAULT_GOVERNANCE.dispatchDailyBudget),
  );
  const [managers, setManagers] = useState<ManagerGovernanceItem[]>([]);
  const [loadingManagers, setLoadingManagers] = useState(true);
  const [updatingRoomId, setUpdatingRoomId] = useState<string | null>(null);
  const [showManagerGovernance, setShowManagerGovernance] = useState(false);
  const [routeRooms, setRouteRooms] = useState<VirtualRoom[] | null>(null);
  const [routeRoomsFailed, setRouteRoomsFailed] = useState(false);
  const [routeFrom, setRouteFrom] = useState<string>(FIXED_ROUTE_ANY_USER);
  const [routeTo, setRouteTo] = useState<string>("");
  const [routeError, setRouteError] = useState<string | null>(null);

  const {
    catalog: llmCatalog,
    loading: llmCatalogLoading,
    error: llmCatalogError,
  } = useLlmCatalog(active && showManagerGovernance);

  const llmSelectState = useMemo(
    () =>
      buildDefaultLlmSelectState({
        current: governance.createdEmployeeDefaultLlm,
        catalog: llmCatalog,
        loading: llmCatalogLoading,
        error: llmCatalogError,
        providers: health?.providers,
        isZh,
      }),
    [
      governance.createdEmployeeDefaultLlm,
      llmCatalog,
      llmCatalogLoading,
      llmCatalogError,
      health?.providers,
      isZh,
    ],
  );

  const flashSaved = useCallback((msg: string) => {
    setSavedTip(msg);
    window.setTimeout(() => {
      setSavedTip((cur) => (cur === msg ? null : cur));
    }, 1800);
  }, []);

  const loadPolicySnapshot = useCallback(async () => {
    try {
      const res = await api.getAuthPolicy();
      setDefaultPreset(res.policy.preset);
      const nextGov = mergeGovernanceState(res.policy.governance, DEFAULT_GOVERNANCE);
      setGovernance(nextGov);
      setBudgetDraft(String(nextGov.dispatchDailyBudget));
      if (Array.isArray(res.managers)) {
        setManagers(res.managers);
        if (res.managers.length > 0) {
          setShowManagerGovernance(true);
        }
      }
    } catch {
      // Keep health fallback
    } finally {
      setLoadingManagers(false);
    }
  }, []);

  useEffect(() => {
    if (active) {
      void loadPolicySnapshot();
    }
  }, [active, loadPolicySnapshot]);

  const handleSelectDefaultPreset = async (preset: PermissionProfilePreset) => {
    if (saving || preset === defaultPreset) return;
    setSaving(true);
    setPresetError(null);
    try {
      const res = await api.updateAuthPolicy({ applyPresetOnly: preset });
      setDefaultPreset(res.policy.preset);
      onPolicyUpdated?.();
      flashSaved(isZh ? "已更新默认权限" : "Default permission saved");
    } catch (err) {
      setPresetError(
        formatGovernanceErrorMessage(
          err,
          "更新默认权限失败，已保留原有设置，请重试。",
          "Failed to update default permission. Previous setting was kept; please retry.",
          isZh,
        ),
      );
    } finally {
      setSaving(false);
    }
  };

  const saveGovernancePatch = async (
    patch: Partial<GovernanceWorkspaceConfig>,
    tip?: string,
    options?: { errorTarget?: "general" | "llm" | "route" },
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (saving) {
      return {
        ok: false,
        error: isZh ? "正在保存中，请稍候。" : "Save already in progress.",
      };
    }
    const errorTarget = options?.errorTarget ?? "general";
    setSaving(true);
    if (errorTarget === "llm") {
      setSavingLlm(true);
      setLlmSaveError(null);
      setLastFailedLlmPatch(null);
    } else if (errorTarget === "general") {
      setGovernanceError(null);
      setLastFailedGovernancePatch(null);
    }
    try {
      const result = await submitGovernancePatch({
        currentGovernance: governance,
        patch,
        updatePolicy: api.updateAuthPolicy,
        isZh,
      });
      if (!result.ok) {
        setBudgetDraft(String(governance.dispatchDailyBudget));
        if (errorTarget === "llm") {
          setLlmSaveError(result.error);
          setLastFailedLlmPatch({ patch, tip });
        } else if (errorTarget === "general") {
          setGovernanceError(result.error);
          setLastFailedGovernancePatch({ patch, tip });
        }
        return { ok: false, error: result.error };
      }
      setGovernance(result.governance);
      setBudgetDraft(String(result.governance.dispatchDailyBudget));
      if (Array.isArray(result.managers)) {
        setManagers(result.managers);
        if (result.managers.length > 0) {
          setShowManagerGovernance(true);
        }
      }
      setGovernanceError(null);
      setLastFailedGovernancePatch(null);
      setLlmSaveError(null);
      setLastFailedLlmPatch(null);
      onPolicyUpdated?.();
      flashSaved(tip || (isZh ? "已保存" : "Saved"));
      return { ok: true };
    } finally {
      setSaving(false);
      if (errorTarget === "llm") {
        setSavingLlm(false);
      }
    }
  };

  const handleDefaultLlmChange = (nextRawValue: string) => {
    if (saving) return;
    if (nextRawValue === llmSelectState.selectedValue) return;
    const nextLlm = decodeDefaultLlmValue(nextRawValue);
    const tip = nextLlm
      ? isZh
        ? `新建 Bot 默认模型已设为 ${nextLlm.mode} / ${nextLlm.model}`
        : `Default model for new bots set to ${nextLlm.mode} / ${nextLlm.model}`
      : isZh
        ? "新建 Bot 默认模型已切换为跟随全局默认"
        : "Default model for new bots set to follow global default";
    void saveGovernancePatch({ createdEmployeeDefaultLlm: nextLlm }, tip, { errorTarget: "llm" });
  };

  const commitBudgetInput = () => {
    const parsed = Number(budgetDraft.trim());
    if (!Number.isFinite(parsed) || parsed < 0) {
      setBudgetDraft(String(governance.dispatchDailyBudget));
      return;
    }
    const clamped = Math.max(0, Math.min(10000, Math.floor(parsed)));
    if (clamped === governance.dispatchDailyBudget) {
      setBudgetDraft(String(clamped));
      return;
    }
    void saveGovernancePatch(
      { dispatchDailyBudget: clamped },
      isZh
        ? clamped === 0
          ? "已关闭自动派单"
          : `每日限额已设为 ${clamped} 单`
        : clamped === 0
          ? "Auto-dispatch disabled"
          : `Daily budget set to ${clamped}`,
    );
  };

  const loadRouteRooms = useCallback(async () => {
    setRouteRoomsFailed(false);
    try {
      const res = await api.listRooms();
      setRouteRooms(res.rooms);
    } catch {
      setRouteRoomsFailed(true);
    }
  }, []);

  useEffect(() => {
    if (showManagerGovernance && routeRooms === null && !routeRoomsFailed) {
      void loadRouteRooms();
    }
  }, [showManagerGovernance, routeRooms, routeRoomsFailed, loadRouteRooms]);

  const fixedRoutes: FixedRouteRule[] = governance.fixedRoutes ?? [];
  const managerIds = useMemo(() => new Set(managers.map((m) => m.roomId)), [managers]);
  const roomById = useMemo(
    () => new Map((routeRooms || []).map((r) => [r.id, r] as const)),
    [routeRooms],
  );
  // Plain employee chats that can be picked as an exact source (hidden sub-rooms / groups excluded).
  const employeeSourceRooms = useMemo(
    () =>
      (routeRooms || []).filter(
        (r) =>
          (r.kind || "direct") === "direct" &&
          !r.parentGroupId &&
          !r.deletedAt &&
          !r.archivedAt &&
          !managerIds.has(r.id),
      ),
    [routeRooms, managerIds],
  );
  const targetManagers = managers.filter((m) => m.roomId !== routeFrom);

  const routeEndpointLabel = (roomId: string): { text: string; missing: boolean } => {
    if (roomId === FIXED_ROUTE_ANY_USER) {
      return {
        text: isZh ? "全部员工（user 权限，含新建项目 bot）" : "All employees (user tier, incl. new project bots)",
        missing: false,
      };
    }
    const manager = managers.find((m) => m.roomId === roomId);
    if (manager) return { text: manager.name, missing: false };
    const room = roomById.get(roomId);
    if (room && !room.deletedAt) return { text: room.name, missing: false };
    // Rooms not loaded yet (or failed): show the raw id instead of claiming it was deleted.
    if (routeRooms === null) return { text: roomId, missing: false };
    return { text: isZh ? `已删除房间（${roomId}）` : `Deleted room (${roomId})`, missing: true };
  };

  const saveFixedRoutes = async (next: FixedRouteRule[], tip: string) => {
    setRouteError(null);
    const result = await saveGovernancePatch({ fixedRoutes: next }, tip, { errorTarget: "route" });
    if (!result.ok) {
      setRouteError(
        result.error || (isZh ? "保存固定路由失败，请重试。" : "Failed to save fixed routes."),
      );
      return false;
    }
    return true;
  };

  const handleAddFixedRoute = async () => {
    const from = routeFrom.trim();
    const to = routeTo.trim();
    if (!from || !to) {
      setRouteError(isZh ? "请同时选择来源和目标主管。" : "Pick both a source and a target manager.");
      return;
    }
    if (to === FIXED_ROUTE_ANY_USER) {
      setRouteError(isZh ? "目标不能是「全部员工」，禁止放开员工互相唤醒。" : "Target cannot be All employees.");
      return;
    }
    if (from === to) {
      setRouteError(isZh ? "来源和目标不能是同一个房间。" : "Source and target must differ.");
      return;
    }
    if (fixedRoutes.some((r) => r.fromRoomId === from && r.toRoomId === to)) {
      setRouteError(isZh ? "这条规则已经存在。" : "This rule already exists.");
      return;
    }
    const ok = await saveFixedRoutes(
      [...fixedRoutes, { fromRoomId: from, toRoomId: to }],
      isZh ? "已添加固定路由" : "Fixed route added",
    );
    if (ok) setRouteTo("");
  };

  const handleRemoveFixedRoute = (rule: FixedRouteRule) => {
    void saveFixedRoutes(
      fixedRoutes.filter((r) => !(r.fromRoomId === rule.fromRoomId && r.toRoomId === rule.toRoomId)),
      isZh ? "已移除固定路由" : "Fixed route removed",
    );
  };

  const handleManagerModeChange = async (roomId: string, nextMode: ManagerDispatchMode | null) => {
    if (updatingRoomId) return;
    setUpdatingRoomId(roomId);
    setGovernanceError(null);
    setLastFailedGovernancePatch(null);
    try {
      const res = await api.updateRoomAuth(roomId, {
        capabilities: { orchestrate: nextMode },
      });
      if (res.room) {
        onRoomUpdated?.(res.room);
      }
      await loadPolicySnapshot();
      onPolicyUpdated?.();
      flashSaved(
        nextMode === null
          ? isZh
            ? "已卸任主管"
            : "Demoted to employee"
          : isZh
            ? "已更新主管调度模式"
            : "Manager mode updated",
      );
    } catch (err) {
      setGovernanceError(
        formatGovernanceErrorMessage(
          err,
          "更新主管状态失败，请重试。",
          "Failed to update manager state. Please retry.",
          isZh,
        ),
      );
    } finally {
      setUpdatingRoomId(null);
    }
  };

  return (
    <div className="space-y-6 p-6">
      {/* Header status banner when saved */}
      {savedTip && (
        <div className="flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50/90 px-3.5 py-2 text-[12px] font-medium text-emerald-700">
          <Check className="h-3.5 w-3.5 shrink-0" />
          <span>{savedTip}</span>
        </div>
      )}

      {/* 0. Native macOS System Permissions (auto-hidden on Windows/Linux) */}
      <MacOsPermissionsSection active={active} />

      <div className="border-t border-slate-100" />

      {/* 1. Default New Chat Permission */}
      <section className="space-y-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-slate-900">
            <Shield className="h-4 w-4 text-slate-500" />
            {isZh ? "普通对话与新建默认权限" : "Default New Chat Permission"}
          </h3>
          <p className="mt-1 text-[12px] leading-relaxed text-slate-500">
            {isZh
              ? "所有新建单聊与群聊默认采用此档位；任意聊天窗底部仍可随时单独覆盖。"
              : "Applied to every newly created chat or group; individual rooms can still override it from the composer."}
          </p>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {DEFAULT_AUTH_OPTIONS.map((opt) => {
            const active = defaultPreset === opt.id;
            const Icon =
              opt.id === "full-auto"
                ? ShieldAlert
                : opt.id === "workspace"
                  ? ShieldCheck
                  : Shield;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={saving}
                onClick={() => void handleSelectDefaultPreset(opt.id)}
                className={`flex flex-col rounded-xl border p-3 text-left transition disabled:opacity-50 ${
                  active
                    ? "border-slate-900 bg-slate-50/90 ring-1 ring-slate-900/15"
                    : "border-slate-200/90 bg-white hover:border-slate-300 hover:bg-slate-50/50"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-900">
                    <Icon
                      className={`h-3.5 w-3.5 ${
                        opt.id === "full-auto"
                          ? "text-amber-600"
                          : opt.id === "workspace"
                            ? "text-emerald-600"
                            : "text-slate-500"
                      }`}
                    />
                    {isZh ? opt.titleZh : opt.titleEn}
                  </span>
                  {active && (
                    <span className="flex h-4 w-4 items-center justify-center rounded-full bg-slate-900 text-white">
                      <Check className="h-2.5 w-2.5" />
                    </span>
                  )}
                </div>
                <span className="mt-1 text-[11px] leading-snug text-slate-500">
                  {isZh ? opt.descZh : opt.descEn}
                </span>
              </button>
            );
          })}
        </div>

        {presetError && (
          <div
            role="alert"
            className="flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50/80 px-2.5 py-1.5 text-[11.5px] text-rose-700"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{presetError}</span>
          </div>
        )}
      </section>

      <div className="border-t border-slate-100" />

      {/* 2. Manager Governance & Active Managers (collapsed by default when no managers assigned) */}
      <section className="space-y-4">
        <button
          type="button"
          onClick={() => setShowManagerGovernance((v) => !v)}
          className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/50 px-3.5 py-2.5 text-left transition hover:bg-slate-50"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-900">
              <Crown className="h-4 w-4 text-rose-500" />
              <span>{isZh ? "多搭档主管调度治理" : "Manager Dispatch Governance"}</span>
              <span className="rounded-full bg-slate-200/70 px-2 py-0.5 text-[10.5px] font-medium text-slate-600">
                {managers.length > 0
                  ? isZh
                    ? `${managers.length} 位主管`
                    : `${managers.length} active`
                  : isZh
                    ? "未启用"
                    : "None"}
              </span>
            </div>
            <p className="mt-0.5 text-[11.5px] text-slate-500">
              {isZh
                ? "管理主管每日免审派单额度、新晋主管调度方式、新建 Bot 默认模型及当前主管列表。"
                : "Configure daily auto-dispatch limits, defaults for new managers and bots, and active managers."}
            </p>
          </div>
          {showManagerGovernance ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
          )}
        </button>

        {showManagerGovernance && (
          <div className="space-y-4">

        {governanceError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50/80 px-3 py-2 text-[11.5px] text-rose-700"
          >
            <div className="flex min-w-0 items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{governanceError}</span>
            </div>
            {lastFailedGovernancePatch && (
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  void saveGovernancePatch(
                    lastFailedGovernancePatch.patch,
                    lastFailedGovernancePatch.tip,
                    { errorTarget: "general" },
                  )
                }
                className="shrink-0 font-medium text-rose-800 underline underline-offset-2 hover:text-rose-950 disabled:opacity-50"
              >
                {isZh ? "重试" : "Retry"}
              </button>
            )}
          </div>
        )}

        {/* 2.1 Daily Dispatch Budget */}
        <div className="rounded-xl border border-slate-200/90 bg-slate-50/40 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-[12.5px] font-semibold text-slate-900">
                {isZh ? "每位主管每日免审派单上限" : "Daily Auto-Dispatch Limit per Manager"}
              </div>
              <div className="mt-0.5 text-[11.5px] text-slate-500">
                {isZh
                  ? "超额后弹出一次性确认卡，批准一次即当天免审，次日 00:00 自动恢复限额；填 0 关闭自动派单。"
                  : "Exceeding prompts one confirmation card; approving once unlocks the rest of today and resets at 00:00. Set 0 to disable."}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={0}
                max={10000}
                step={1}
                value={budgetDraft}
                disabled={saving}
                onChange={(e) => setBudgetDraft(e.target.value)}
                onBlur={commitBudgetInput}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.currentTarget.blur();
                  }
                }}
                aria-label={isZh ? "每日免审派单上限" : "Daily dispatch budget"}
                className="w-24 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-right text-[13px] font-semibold text-slate-900 outline-none focus:border-slate-400"
              />
              <span className="text-[12px] text-slate-500">{isZh ? "单 / 天" : "/ day"}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {BUDGET_PRESETS.map((preset) => {
              const active = governance.dispatchDailyBudget === preset.value;
              return (
                <button
                  key={preset.value}
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    void saveGovernancePatch(
                      { dispatchDailyBudget: preset.value },
                      isZh
                        ? preset.value === 0
                          ? "已关闭自动派单"
                          : `每日限额已设为 ${preset.value} 单`
                        : preset.value === 0
                          ? "Auto-dispatch disabled"
                          : `Daily budget set to ${preset.value}`,
                    )
                  }
                  className={`rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-50 ${
                    active
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900"
                  }`}
                >
                  {isZh ? preset.labelZh : preset.labelEn}
                </button>
              );
            })}
          </div>
        </div>

        {/* 2.2 Default Manager Mode & Created Employee Preset */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-slate-200/90 bg-white p-3.5 space-y-2.5">
            <div className="text-[12.5px] font-semibold text-slate-900">
              {isZh ? "新晋主管默认调度模式" : "Default Mode for New Managers"}
            </div>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  {
                    id: "allow" as ManagerDispatchMode,
                    zh: "额度内直接派",
                    en: "Auto in Budget",
                  },
                  {
                    id: "ask" as ManagerDispatchMode,
                    zh: "每次先确认",
                    en: "Ask Each Time",
                  },
                ] as const
              ).map((opt) => {
                const active = governance.defaultManagerMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={saving}
                    onClick={() => void saveGovernancePatch({ defaultManagerMode: opt.id })}
                    className={`rounded-lg border px-2.5 py-2 text-center text-[12px] font-medium transition disabled:opacity-50 ${
                      active
                        ? "border-slate-900 bg-slate-900 text-white"
                        : "border-slate-200 bg-slate-50/70 text-slate-600 hover:border-slate-300 hover:text-slate-900"
                    }`}
                  >
                    {isZh ? opt.zh : opt.en}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] leading-snug text-slate-500">
              {isZh
                ? "在通讯录把搭档「升为主管」时自动套用此档位。"
                : "Applied automatically when promoting a partner to manager."}
            </p>
          </div>

          <div className="rounded-xl border border-slate-200/90 bg-white p-3.5 space-y-2.5">
            <label
              htmlFor="created-employee-default-preset-select"
              className="flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-900"
            >
              <UserPlus className="h-3.5 w-3.5 text-slate-500" />
              {isZh ? "主管新建员工的默认权限" : "Manager-Created Employee Default"}
            </label>
            <select
              id="created-employee-default-preset-select"
              value={governance.createdEmployeeDefaultPreset}
              disabled={saving}
              onChange={(e) =>
                void saveGovernancePatch({
                  createdEmployeeDefaultPreset: e.target.value as CreatedEmployeePresetPolicy,
                })
              }
              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-[12px] font-medium text-slate-900 outline-none focus:border-slate-400 focus-visible:ring-2 focus-visible:ring-slate-900/10 disabled:opacity-50"
            >
              {EMPLOYEE_PRESET_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {isZh ? opt.labelZh : opt.labelEn}
                </option>
              ))}
            </select>
            <p className="text-[11px] leading-snug text-slate-500">
              {isZh
                ? "主管通过工作区工具新建的新人一律为普通员工，初始权限按此项生效。"
                : "New hires created by managers are always employees with this initial preset."}
            </p>
          </div>

          <div className="rounded-xl border border-slate-200/90 bg-white p-3.5 space-y-2.5 sm:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="created-employee-default-llm-select"
                className="flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-900"
              >
                <Sparkles className="h-3.5 w-3.5 text-slate-500" />
                {isZh ? "新建 Bot 的默认模型" : "Default Model for New Bots"}
              </label>
              <div className="flex items-center gap-2">
                {(llmCatalogLoading || savingLlm) && (
                  <span
                    aria-live="polite"
                    className="inline-flex items-center gap-1 text-[11px] text-slate-500"
                  >
                    <Loader2 className="h-3 w-3 animate-spin" />
                    {savingLlm
                      ? isZh
                        ? "正在保存…"
                        : "Saving…"
                      : isZh
                        ? "正在加载模型列表…"
                        : "Loading models…"}
                  </span>
                )}
                <button
                  type="button"
                  disabled={llmCatalogLoading || saving}
                  onClick={() => void loadLlmCatalog(true)}
                  aria-label={isZh ? "刷新模型列表" : "Refresh model catalog"}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:border-slate-300 hover:text-slate-900 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${llmCatalogLoading ? "animate-spin" : ""}`} />
                  <span>{isZh ? "刷新列表" : "Refresh"}</span>
                </button>
              </div>
            </div>

            <select
              id="created-employee-default-llm-select"
              aria-describedby="created-employee-default-llm-hint"
              value={llmSelectState.selectedValue}
              disabled={saving || (llmCatalogLoading && !llmCatalog)}
              onChange={(e) => handleDefaultLlmChange(e.target.value)}
              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-[12px] font-medium text-slate-900 outline-none focus:border-slate-400 focus-visible:ring-2 focus-visible:ring-slate-900/10 disabled:opacity-50"
            >
              <option value={FOLLOW_GLOBAL_SELECT_VALUE}>
                {isZh ? "跟随全局默认" : "Follow global default"}
              </option>
              {llmSelectState.unavailableSavedOption && (
                <option value={llmSelectState.unavailableSavedOption.value}>
                  {llmSelectState.unavailableSavedOption.label}
                </option>
              )}
              {llmSelectState.groups.map((group) => (
                <optgroup key={group.mode} label={group.label}>
                  {group.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>

            <p id="created-employee-default-llm-hint" className="text-[11px] leading-snug text-slate-500">
              {isZh
                ? "通过工作区工具或常规建房新创建的 Bot 房间会自动锁定此模型，不随全局默认模型切换而漂移；设为「跟随全局默认」后新建房间不再单独绑定，已有房间不受影响。"
                : "Newly created bot rooms automatically bind to this model so switching the global default will not drift them. Set to Follow global default to leave new rooms unbound; existing rooms are untouched."}
            </p>

            {llmSelectState.isCurrentUnavailable && !llmCatalogError && (
              <div className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-800">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {isZh
                    ? "当前已保存的模型不在已启用模型目录中，配置仍会保留；若对应模块未启用，运行期将安全回落到全局可用模型。"
                    : "The saved model is not in the currently enabled catalog. Your setting is preserved and will safely fall back to the global model at runtime if the provider is disabled."}
                </span>
              </div>
            )}

            {llmSelectState.isEmptyCatalog && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-slate-200 bg-slate-50/50 px-2.5 py-1.5 text-[11px] text-slate-500">
                <span>
                  {isZh
                    ? "当前未检测到已启用模型，仍可切换为「跟随全局默认」，或在模型设置中启用模块后刷新。"
                    : "No enabled models found. You can switch to Follow global default or refresh after enabling a provider."}
                </span>
                <button
                  type="button"
                  disabled={llmCatalogLoading || saving}
                  onClick={() => void loadLlmCatalog(true)}
                  className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900 disabled:opacity-50"
                >
                  {isZh ? "重新加载" : "Reload"}
                </button>
              </div>
            )}

            {llmCatalogError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11.5px] text-amber-800"
              >
                <div className="flex min-w-0 items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    {isZh
                      ? `模型目录加载失败（已保留原有配置）：${llmCatalogError}`
                      : `Failed to load model catalog (saved setting preserved): ${llmCatalogError}`}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={llmCatalogLoading || saving}
                  onClick={() => void loadLlmCatalog(true)}
                  className="shrink-0 font-medium text-amber-900 underline underline-offset-2 hover:text-amber-950 disabled:opacity-50"
                >
                  {isZh ? "重试" : "Retry"}
                </button>
              </div>
            )}

            {llmSaveError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50/80 px-2.5 py-1.5 text-[11.5px] text-rose-700"
              >
                <div className="flex min-w-0 items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{llmSaveError}</span>
                </div>
                {lastFailedLlmPatch && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() =>
                      void saveGovernancePatch(
                        lastFailedLlmPatch.patch,
                        lastFailedLlmPatch.tip,
                        { errorTarget: "llm" },
                      )
                    }
                    className="shrink-0 font-medium text-rose-800 underline underline-offset-2 hover:text-rose-950 disabled:opacity-50"
                  >
                    {isZh ? "重试" : "Retry"}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* 2.3 Fixed-route whitelist (manager handoffs + employee upward reports) */}
        <div className="rounded-xl border border-slate-200/90 bg-white p-3.5 space-y-3">
          <div>
            <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-900">
              <Route className="h-3.5 w-3.5 text-slate-500" />
              {isZh ? "固定路由白名单" : "Fixed-Route Whitelist"}
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-medium text-slate-600">
                {fixedRoutes.length}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] leading-snug text-slate-500">
              {isZh
                ? "只有列在这里的「来源 → 主管」才能唤醒主管房间。来源选「全部员工」时，所有普通员工（含以后新建的项目 bot）都能向该主管上行汇报；员工之间仍不能互相唤醒，同一条路由链回弹或超过跳数会自动熔断。"
                : "Only listed source → manager pairs may wake a manager room. With All employees as source, every employee (incl. future project bots) can report upward to that manager; employees still cannot wake each other, and echo loops or hop overflow are cut off automatically."}
            </p>
          </div>

          {fixedRoutes.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/40 px-3 py-3 text-center text-[11.5px] text-slate-500">
              {isZh ? "尚未配置固定路由，主管房间只接受老板直接唤醒。" : "No fixed routes yet; manager rooms only wake on your direct messages."}
            </div>
          ) : (
            <ul className="space-y-1.5">
              {fixedRoutes.map((rule) => {
                const from = routeEndpointLabel(rule.fromRoomId);
                const to = routeEndpointLabel(rule.toRoomId);
                const isWildcard = rule.fromRoomId === FIXED_ROUTE_ANY_USER;
                const targetNotManager =
                  !loadingManagers && !to.missing && !managerIds.has(rule.toRoomId);
                return (
                  <li
                    key={`${rule.fromRoomId}->${rule.toRoomId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-slate-50/50 px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px]">
                      <span
                        className={`truncate rounded-md px-1.5 py-0.5 font-medium ${
                          isWildcard
                            ? "bg-emerald-50 text-emerald-700"
                            : from.missing
                              ? "bg-slate-100 text-slate-400 line-through"
                              : "bg-white text-slate-800"
                        }`}
                        title={rule.fromRoomId}
                      >
                        {from.text}
                      </span>
                      <ArrowRight className="h-3 w-3 shrink-0 text-slate-400" />
                      <span
                        className={`truncate rounded-md px-1.5 py-0.5 font-medium ${
                          to.missing ? "bg-slate-100 text-slate-400 line-through" : "bg-rose-50 text-rose-600"
                        }`}
                        title={rule.toRoomId}
                      >
                        {to.text}
                      </span>
                      {targetNotManager && (
                        <span className="inline-flex items-center gap-1 text-[10.5px] text-amber-600">
                          <AlertTriangle className="h-3 w-3" />
                          {isZh ? "目标已不是主管，规则暂不生效" : "Target is no longer a manager; inactive"}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleRemoveFixedRoute(rule)}
                      aria-label={
                        isZh ? `移除固定路由 ${from.text} → ${to.text}` : `Remove fixed route ${from.text} → ${to.text}`
                      }
                      className="rounded-md p-1 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={routeFrom}
              disabled={saving}
              onChange={(e) => {
                setRouteFrom(e.target.value);
                if (e.target.value === routeTo) setRouteTo("");
                setRouteError(null);
              }}
              aria-label={isZh ? "固定路由来源" : "Fixed route source"}
              className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[12px] font-medium text-slate-900 outline-none focus:border-slate-400 disabled:opacity-50"
            >
              <option value={FIXED_ROUTE_ANY_USER}>
                {isZh ? "全部员工（user 权限，含新建项目 bot）" : "All employees (user tier, incl. new project bots)"}
              </option>
              {managers.length > 0 && (
                <optgroup label={isZh ? "主管（同级移交）" : "Managers (peer handoff)"}>
                  {managers.map((m) => (
                    <option key={m.roomId} value={m.roomId}>
                      {m.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {employeeSourceRooms.length > 0 && (
                <optgroup label={isZh ? "单个员工" : "Single employee"}>
                  {employeeSourceRooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <select
              value={routeTo}
              disabled={saving || targetManagers.length === 0}
              onChange={(e) => {
                setRouteTo(e.target.value);
                setRouteError(null);
              }}
              aria-label={isZh ? "固定路由目标主管" : "Fixed route target manager"}
              className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[12px] font-medium text-slate-900 outline-none focus:border-slate-400 disabled:opacity-50"
            >
              <option value="">
                {targetManagers.length === 0
                  ? isZh
                    ? "暂无可选主管"
                    : "No managers available"
                  : isZh
                    ? "选择目标主管…"
                    : "Pick target manager…"}
              </option>
              {targetManagers.map((m) => (
                <option key={m.roomId} value={m.roomId}>
                  {m.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={saving || !routeTo}
              onClick={() => void handleAddFixedRoute()}
              className="rounded-lg border border-slate-900 bg-slate-900 px-3 py-1.5 text-[12px] font-medium text-white transition hover:bg-slate-800 disabled:opacity-50"
            >
              {isZh ? "添加" : "Add"}
            </button>
          </div>

          {routeRoomsFailed && (
            <div className="flex items-center gap-2 text-[11px] text-slate-500">
              <span>{isZh ? "员工列表加载失败，单个员工暂不可选。" : "Failed to load employees; single-employee sources unavailable."}</span>
              <button
                type="button"
                onClick={() => void loadRouteRooms()}
                className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900"
              >
                {isZh ? "重试" : "Retry"}
              </button>
            </div>
          )}
          {routeError && (
            <div
              role="alert"
              className="flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50/80 px-2.5 py-1.5 text-[11.5px] text-rose-700"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{routeError}</span>
            </div>
          )}
        </div>

        <div className="border-t border-slate-100" />

        {/* 3. Active Managers Overview */}
        <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-slate-900">
              <Users className="h-4 w-4 text-slate-500" />
              {isZh ? "当前主管一览" : "Active Managers"}
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                {managers.length}
              </span>
            </h3>
            <p className="mt-0.5 text-[12px] text-slate-500">
              {isZh
                ? "查看每位主管今日派单进度，可随时切换调度模式或卸任；任命新主管请前往「通讯录」搭档名片。"
                : "Monitor today's dispatches per manager, switch approval mode, or demote. Promote new managers from Contacts."}
            </p>
          </div>
        </div>

        {loadingManagers ? (
          <div className="rounded-xl border border-slate-200/80 bg-slate-50/40 px-4 py-5 text-center text-[12px] text-slate-400">
            {isZh ? "正在加载主管列表…" : "Loading managers…"}
          </div>
        ) : managers.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/40 px-4 py-5 text-center text-[12px] text-slate-500">
            {isZh
              ? "当前尚未任命任何主管。可在「通讯录」中选中任意搭档点击「升为主管」。"
              : "No managers assigned yet. Open Contacts and click Promote to Manager on any partner."}
          </div>
        ) : (
          <div className="space-y-2">
            {managers.map((m) => {
              const busy = updatingRoomId === m.roomId;
              const budget = governance.dispatchDailyBudget;
              const usageText =
                budget <= 0
                  ? isZh
                    ? "自动派单已关闭"
                    : "Auto-dispatch off"
                  : m.dailyOverrideActive
                    ? isZh
                      ? `今日已派 ${m.dispatchesToday} 单 · 今日已免审`
                      : `${m.dispatchesToday} today · Unlocked today`
                    : isZh
                      ? `今日已派 ${m.dispatchesToday} / ${budget} 单`
                      : `${m.dispatchesToday} / ${budget} today`;
              return (
                <div
                  key={m.roomId}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/90 bg-white px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <PersonaAvatar
                      name={m.name}
                      avatar={m.avatar}
                      className="h-9 w-9 rounded-xl"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-semibold text-slate-900">
                          {m.name}
                        </span>
                        <span className="shrink-0 rounded-md bg-rose-50 px-1.5 py-0.5 text-[10.5px] font-medium text-rose-600">
                          {isZh ? "主管" : "Manager"}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                        {m.role && <span className="truncate max-w-[180px]">{m.role}</span>}
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-medium text-slate-600">
                          {usageText}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-[11px]">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleManagerModeChange(m.roomId, "allow")}
                        className={`rounded-md px-2 py-1 font-medium transition ${
                          m.orchestrate === "allow"
                            ? "bg-white text-slate-900 shadow-2xs"
                            : "text-slate-500 hover:text-slate-800"
                        }`}
                      >
                        {isZh ? "直接派单" : "Auto"}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleManagerModeChange(m.roomId, "ask")}
                        className={`rounded-md px-2 py-1 font-medium transition ${
                          m.orchestrate === "ask"
                            ? "bg-white text-slate-900 shadow-2xs"
                            : "text-slate-500 hover:text-slate-800"
                        }`}
                      >
                        {isZh ? "每次确认" : "Ask"}
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleManagerModeChange(m.roomId, null)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11.5px] font-medium text-slate-600 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"
                    >
                      {isZh ? "卸任" : "Demote"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        </div>
          </div>
        )}
      </section>
    </div>
  );
}
