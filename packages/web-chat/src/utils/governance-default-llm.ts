import type {
  api,
  CreatedEmployeeDefaultLlm,
  GovernanceWorkspaceConfig,
  HealthInfo,
} from "../api";
import type { LlmCatalog } from "./llm-effort";

export const DEFAULT_CREATED_EMPLOYEE_LLM: CreatedEmployeeDefaultLlm = {
  mode: "openai-compatible",
  model: "xiaomi/mimo-v2.6-pro",
};

export const DEFAULT_GOVERNANCE_CONFIG: GovernanceWorkspaceConfig = {
  dispatchDailyBudget: 30,
  defaultManagerMode: "allow",
  createdEmployeeDefaultPreset: "inherit",
  createdEmployeeDefaultLlm: DEFAULT_CREATED_EMPLOYEE_LLM,
  fixedRoutes: [],
};

export const FOLLOW_GLOBAL_SELECT_VALUE = "";

export interface DefaultLlmSelectOption {
  value: string;
  label: string;
  mode: string;
  model: string;
}

export interface DefaultLlmSelectGroup {
  mode: string;
  label: string;
  options: DefaultLlmSelectOption[];
}

export interface DefaultLlmSelectState {
  selectedValue: string;
  groups: DefaultLlmSelectGroup[];
  unavailableSavedOption: DefaultLlmSelectOption | null;
  isCurrentUnavailable: boolean;
  hasCatalogModels: boolean;
  isEmptyCatalog: boolean;
}

export function normalizeCreatedEmployeeDefaultLlm(
  raw: unknown,
  fallback: CreatedEmployeeDefaultLlm | null = DEFAULT_CREATED_EMPLOYEE_LLM,
): CreatedEmployeeDefaultLlm | null {
  if (raw === null) return null;
  if (raw === undefined) return fallback ? { ...fallback } : null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return fallback ? { ...fallback } : null;
  }
  const rec = raw as Record<string, unknown>;
  const mode = typeof rec.mode === "string" ? rec.mode.trim() : "";
  const model = typeof rec.model === "string" ? rec.model.trim() : "";
  if (!mode || !model) {
    return fallback ? { ...fallback } : null;
  }
  const effort = typeof rec.effort === "string" ? rec.effort.trim() : "";
  return effort ? { mode, model, effort } : { mode, model };
}

export function mergeGovernanceState(
  incoming?: Partial<GovernanceWorkspaceConfig> | null,
  fallback: GovernanceWorkspaceConfig = DEFAULT_GOVERNANCE_CONFIG,
): GovernanceWorkspaceConfig {
  const baseLlm = normalizeCreatedEmployeeDefaultLlm(
    fallback.createdEmployeeDefaultLlm,
    DEFAULT_CREATED_EMPLOYEE_LLM,
  );
  if (!incoming || typeof incoming !== "object") {
    return {
      dispatchDailyBudget: fallback.dispatchDailyBudget,
      defaultManagerMode: fallback.defaultManagerMode,
      createdEmployeeDefaultPreset: fallback.createdEmployeeDefaultPreset,
      createdEmployeeDefaultLlm: baseLlm,
      fixedRoutes: Array.isArray(fallback.fixedRoutes) ? [...fallback.fixedRoutes] : [],
    };
  }
  const hasLlmKey = Object.prototype.hasOwnProperty.call(incoming, "createdEmployeeDefaultLlm");
  return {
    dispatchDailyBudget:
      typeof incoming.dispatchDailyBudget === "number" && Number.isFinite(incoming.dispatchDailyBudget)
        ? incoming.dispatchDailyBudget
        : fallback.dispatchDailyBudget,
    defaultManagerMode:
      incoming.defaultManagerMode === "allow" || incoming.defaultManagerMode === "ask"
        ? incoming.defaultManagerMode
        : fallback.defaultManagerMode,
    createdEmployeeDefaultPreset:
      incoming.createdEmployeeDefaultPreset === "inherit" ||
      incoming.createdEmployeeDefaultPreset === "readonly" ||
      incoming.createdEmployeeDefaultPreset === "workspace" ||
      incoming.createdEmployeeDefaultPreset === "full-auto"
        ? incoming.createdEmployeeDefaultPreset
        : fallback.createdEmployeeDefaultPreset,
    createdEmployeeDefaultLlm: hasLlmKey
      ? normalizeCreatedEmployeeDefaultLlm(incoming.createdEmployeeDefaultLlm, baseLlm)
      : baseLlm,
    fixedRoutes: Array.isArray(incoming.fixedRoutes)
      ? incoming.fixedRoutes
      : Array.isArray(fallback.fixedRoutes)
        ? [...fallback.fixedRoutes]
        : [],
  };
}

export function encodeDefaultLlmValue(llm: CreatedEmployeeDefaultLlm | null | undefined): string {
  if (!llm) return FOLLOW_GLOBAL_SELECT_VALUE;
  const mode = typeof llm.mode === "string" ? llm.mode.trim() : "";
  const model = typeof llm.model === "string" ? llm.model.trim() : "";
  if (!mode || !model) return FOLLOW_GLOBAL_SELECT_VALUE;
  return JSON.stringify([mode, model]);
}

export function decodeDefaultLlmValue(raw: string): CreatedEmployeeDefaultLlm | null {
  if (!raw || raw === FOLLOW_GLOBAL_SELECT_VALUE) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      const mode = parsed[0].trim();
      const model = parsed[1].trim();
      if (mode && model) return { mode, model };
    }
  } catch {
    // Ignore malformed value
  }
  return null;
}

export function getGovernanceProviderLabel(
  mode: string,
  providers: HealthInfo["providers"] | undefined,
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
      const matched = providers?.find((p) => p.id === mode);
      if (matched) return isZh ? matched.shortNameZh || matched.shortName : matched.shortName;
      return mode;
    }
  }
}

export function formatDefaultLlmOptionLabel(mode: string, modelId: string, displayName?: string): string {
  const cleanDisplay = (displayName || "").trim();
  if (cleanDisplay && cleanDisplay !== modelId) {
    return `${mode} / ${modelId} (${cleanDisplay})`;
  }
  return `${mode} / ${modelId}`;
}

export function buildDefaultLlmSelectState(params: {
  current: CreatedEmployeeDefaultLlm | null | undefined;
  catalog: LlmCatalog | null;
  loading: boolean;
  error: string | null;
  providers?: HealthInfo["providers"];
  isZh: boolean;
}): DefaultLlmSelectState {
  const { current, catalog, loading, error, providers, isZh } = params;
  const normalizedCurrent =
    current === undefined
      ? DEFAULT_CREATED_EMPLOYEE_LLM
      : normalizeCreatedEmployeeDefaultLlm(current, null);
  const selectedValue = encodeDefaultLlmValue(normalizedCurrent);

  const groups: DefaultLlmSelectGroup[] = [];
  const seenValues = new Set<string>();

  for (const provider of catalog?.providers ?? []) {
    const mode = provider.mode.trim();
    if (!mode || !Array.isArray(provider.models) || provider.models.length === 0) continue;
    const options: DefaultLlmSelectOption[] = [];
    for (const model of provider.models) {
      const modelId = model.id.trim();
      if (!modelId) continue;
      const value = encodeDefaultLlmValue({ mode, model: modelId });
      if (seenValues.has(value)) continue;
      seenValues.add(value);
      options.push({
        value,
        label: formatDefaultLlmOptionLabel(mode, modelId, model.label),
        mode,
        model: modelId,
      });
    }
    if (options.length > 0) {
      const shortName = getGovernanceProviderLabel(mode, providers, isZh);
      const groupLabel = shortName === mode ? mode : `${shortName} (${mode})`;
      groups.push({ mode, label: groupLabel, options });
    }
  }

  let unavailableSavedOption: DefaultLlmSelectOption | null = null;
  const isInitialCatalogLoading = loading && catalog === null;

  if (normalizedCurrent && !seenValues.has(selectedValue)) {
    const suffix = isInitialCatalogLoading
      ? ""
      : isZh
        ? "（当前不可用）"
        : " (Currently unavailable)";
    unavailableSavedOption = {
      value: selectedValue,
      label: `${normalizedCurrent.mode} / ${normalizedCurrent.model}${suffix}`,
      mode: normalizedCurrent.mode,
      model: normalizedCurrent.model,
    };
  }

  const hasCatalogModels = groups.length > 0;
  const isCurrentUnavailable = Boolean(unavailableSavedOption && !isInitialCatalogLoading);
  const isEmptyCatalog = !loading && !error && catalog !== null && !hasCatalogModels;

  return {
    selectedValue,
    groups,
    unavailableSavedOption,
    isCurrentUnavailable,
    hasCatalogModels,
    isEmptyCatalog,
  };
}

export function formatGovernanceErrorMessage(
  err: unknown,
  fallbackZh: string,
  fallbackEn: string,
  isZh: boolean,
): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || "";
  if (firstLine && firstLine.length <= 240 && !/^\s*at\s+/.test(firstLine)) {
    return firstLine;
  }
  return isZh ? fallbackZh : fallbackEn;
}

export async function submitGovernancePatch(params: {
  currentGovernance: GovernanceWorkspaceConfig;
  patch: Partial<GovernanceWorkspaceConfig>;
  updatePolicy: typeof api.updateAuthPolicy;
  isZh: boolean;
}): Promise<
  | {
      ok: true;
      governance: GovernanceWorkspaceConfig;
      managers?: Awaited<ReturnType<typeof api.updateAuthPolicy>>["managers"];
    }
  | {
      ok: false;
      governance: GovernanceWorkspaceConfig;
      error: string;
    }
> {
  const { currentGovernance, patch, updatePolicy, isZh } = params;
  try {
    const res = await updatePolicy({ governance: patch });
    const fallbackGov = mergeGovernanceState(patch, currentGovernance);
    const nextGov = mergeGovernanceState(res.policy.governance, fallbackGov);
    return { ok: true, governance: nextGov, managers: res.managers };
  } catch (err) {
    return {
      ok: false,
      governance: currentGovernance,
      error: formatGovernanceErrorMessage(
        err,
        "保存治理配置失败，已保留原有设置，请重试。",
        "Failed to save governance setting. Previous value was kept; please retry.",
        isZh,
      ),
    };
  }
}
