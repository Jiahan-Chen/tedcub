import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { THINKING_EFFORTS, isThinkingEffort, splitAgyModel, type ThinkingEffort } from "@chat-sop/sop-kernel";
import { AGY_PLUGIN_PRESET_MODELS, type ProviderModulePublicState } from "@chat-sop/provider-plugins";
import {
  canPrewarmAgyModels, discoverAgyModelsWithStatus, listClaudeModels, listCodexModels,
  resolveExternalCliBinary, type AgyDiscoveredModel,
} from "@chat-sop/harness-pi";

export interface CatalogModel {
  id: string;
  displayName: string;
  rawModelId?: string;
  supportsReasoning: boolean;
  effortLevels: ThinkingEffort[];
  defaultEffort?: ThinkingEffort;
  effortModelMap?: Partial<Record<ThinkingEffort, string>>;
  contextWindow?: number;
  maxOutputTokens?: number;
  providerGroup?: string;
}

function safeLabel(value: unknown, maxLength = 100): string | undefined {
  return typeof value === "string" && value.length <= maxLength
    && /^[\p{L}\p{N}_ .+:/()-]+$/u.test(value)
    && !/(?:sk-|bearer |token[: ])/i.test(value) ? value.trim() || undefined : undefined;
}

function plainModel(id: string): CatalogModel {
  return { id, displayName: id, supportsReasoning: false, effortLevels: [] };
}

const AGY_GEMINI_FAMILY = /^(?:gemini|orchestrator)(?:$|[\s_.:/(-])/i;

export function normalizeAgyModels(models: ReadonlyArray<string | AgyDiscoveredModel>): CatalogModel[] {
  const result = new Map<string, CatalogModel>();
  for (const item of models) {
    const { id, displayName } = typeof item === "string" ? { id: item, displayName: undefined } : item;
    const { model, effort } = splitAgyModel(id);
    const entry = result.get(model) ?? { ...plainModel(model), providerGroup: "agy-3p" };
    const effortLabel = effort && `(${effort})`;
    if (displayName && (entry.displayName === model || !effort)) {
      entry.displayName = effortLabel && displayName.toLowerCase().endsWith(effortLabel)
        ? displayName.slice(0, -effortLabel.length).trimEnd() || model
        : displayName;
    }
    if (AGY_GEMINI_FAMILY.test(model) || (displayName && AGY_GEMINI_FAMILY.test(displayName))) {
      entry.providerGroup = "agy-gemini";
    }
    if (effort) {
      entry.effortModelMap ??= {};
      entry.effortModelMap[effort] = id;
    } else {
      entry.rawModelId = id;
    }
    result.set(model, entry);
  }
  for (const model of result.values()) {
    model.effortLevels = THINKING_EFFORTS.filter((effort) => model.effortModelMap?.[effort]);
    model.supportsReasoning = model.effortLevels.length > 0;
    model.defaultEffort = model.effortLevels.includes("medium") ? "medium" : model.effortLevels[0];
    model.rawModelId ??= model.defaultEffort && model.effortModelMap?.[model.defaultEffort];
  }
  return [...result.values()];
}

export function parseModelMetadata(rows: unknown): CatalogModel[] {
  if (!Array.isArray(rows)) return [];
  const models = new Map<string, CatalogModel>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || (row.visibility === "hide" || row.hidden === true)) continue;
    const id = safeLabel(row.model ?? row.slug ?? row.id, 200);
    if (!id) continue;
    const levels: unknown = row.reasoning_levels ?? row.supported_reasoning_levels ?? row.supportedReasoningEfforts ?? row.supportedEffortLevels;
    const effortLevels = Array.isArray(levels)
      ? [...new Set(levels.map((level) => level?.effort ?? level?.reasoningEffort ?? level).filter(isThinkingEffort))]
      : [];
    const defaultLevel: unknown = row.default_reasoning_level ?? row.defaultReasoningEffort;
    const contextWindow: unknown = row.context_window ?? row.context_length ?? row.contextWindow;
    const outputLimits: unknown[] = [row.max_output_tokens, row.max_completion_tokens, row.maxOutputTokens];
    const maxOutputTokens = outputLimits.find(
      (value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    );
    models.set(id, {
      id,
      displayName: safeLabel(row.display_name ?? row.displayName) ?? id,
      supportsReasoning: row.reasoning === true || row.supportsEffort === true || effortLevels.length > 0,
      effortLevels,
      defaultEffort: isThinkingEffort(defaultLevel) && effortLevels.includes(defaultLevel) ? defaultLevel : effortLevels[0],
      contextWindow: typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : undefined,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      providerGroup: safeLabel(row.owned_by) ?? (id.includes("/") ? id.split("/")[0] : undefined),
    });
  }
  return [...models.values()];
}

const CODEX_EFFORTS: ThinkingEffort[] = ["low", "medium", "high", "xhigh"];
const CLAUDE_EFFORTS: ThinkingEffort[] = ["low", "medium", "high", "max"];

function presetModels(module: ProviderModulePublicState): CatalogModel[] {
  if (module.id === "gemini-cli") return normalizeAgyModels(AGY_PLUGIN_PRESET_MODELS);
  const ids = [...new Set([...module.models, module.defaultModel].filter(Boolean))];
  const effortLevels = module.id === "claude-cli" ? CLAUDE_EFFORTS : module.id === "codex-cli" ? CODEX_EFFORTS : [];
  return ids.map((id) => ({
    ...plainModel(id), effortLevels,
    supportsReasoning: effortLevels.length > 0, defaultEffort: effortLevels.length ? "medium" : undefined,
  }));
}

type CatalogResult = { models: CatalogModel[]; source: "live" | "preset"; stale?: boolean };
type CatalogProviderConfig = { baseUrl?: string; apiKey?: string };

export class LlmCatalog {
  private cache = new Map<string, { baseUrl: string; expiresAt: number; value: CatalogResult; liveIds: Set<string> }>();
  private pending = new Map<string, {
    baseUrl: string;
    promise: Promise<CatalogResult>;
    agyDiscovery?: ReturnType<typeof discoverAgyModelsWithStatus>;
    refresh: boolean;
  }>();

  prewarmOpenAiCompatible(modules: ProviderModulePublicState[], config?: CatalogProviderConfig): void {
    const module = modules.find((m) => m.id === "openai-compatible" && m.enabled && m.available);
    if (module) void this.get(module, config).catch(() => {});
  }

  prewarmAgy(modules: ProviderModulePublicState[]): void {
    const module = modules.find((m) => m.id === "gemini-cli" && m.enabled && m.available);
    if (module && canPrewarmAgyModels()) void this.get(module).catch(() => {});
  }

  async get(module: ProviderModulePublicState, config?: CatalogProviderConfig, refresh = false) {
    const baseUrl = config?.baseUrl ?? module.baseUrl ?? "";
    const isAgy = module.id === "gemini-cli";
    const pending = this.pending.get(module.id);
    if (isAgy && pending?.baseUrl === baseUrl && (!refresh || pending.refresh)) return pending.promise;
    const cached = this.cache.get(module.id);
    if (!refresh && cached?.baseUrl === baseUrl && cached.expiresAt > Date.now()) return cached.value;
    const agyDiscovery = isAgy ? discoverAgyModelsWithStatus({ force: refresh }) : undefined;
    // An ordinary request can be resolving from the harness cache. Only share it with a
    // forced request when both are actually waiting for the same CLI call.
    if (pending?.baseUrl === baseUrl && pending.agyDiscovery === agyDiscovery) return pending.promise;
    const discovery = agyDiscovery
      ? agyDiscovery.then(({ models, stale }) => ({ models: normalizeAgyModels(models), stale }))
      : this.discover(module, baseUrl, config?.apiKey, refresh).then((models) => ({ models, stale: undefined }));
    let liveIds = new Set<string>();
    const promise = discovery
      .catch(() => ({ models: [], stale: undefined }))
      .then(({ models, stale }): CatalogResult => {
        if (!models.length) return { models: presetModels(module), source: "preset" };
        if (isAgy) {
          liveIds = new Set(models.map(({ id }) => id));
          return { models, source: "live", stale };
        }
        const live = new Map(models.map((model) => [model.id, model]));
        liveIds = new Set(live.keys());
        for (const preset of presetModels(module)) {
          if (!live.has(preset.id)) live.set(preset.id, preset);
        }
        return { models: [...live.values()], source: "live" };
      })
      .then((value) => {
        if (this.pending.get(module.id)?.promise === promise) {
          this.cache.set(module.id, {
            baseUrl, expiresAt: Date.now() + (value.source === "live" && !value.stale ? 300_000 : 30_000), value, liveIds,
          });
          this.pending.delete(module.id);
        }
        return value;
      });
    this.pending.set(module.id, { baseUrl, promise, agyDiscovery, refresh });
    return promise;
  }

  peek(mode: string, model: string, baseUrl?: string, liveOnly = false): CatalogModel | undefined {
    const id = mode === "gemini-cli" ? splitAgyModel(model).model : model;
    const cached = this.cache.get(mode);
    if (baseUrl !== undefined && cached?.baseUrl !== baseUrl) return undefined;
    if (liveOnly && (!cached || cached.expiresAt <= Date.now() || !cached.liveIds.has(id))) return undefined;
    return cached?.value.models.find((item) => item.id === id);
  }

  private async discover(module: ProviderModulePublicState, endpoint: string, key?: string, refresh = false) {
    if (module.id === "codex-cli") {
      const root = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
      const cached = await readFile(join(root, "models_cache.json"), "utf8")
        .then((body) => parseModelMetadata(JSON.parse(body).models)).catch(() => []);
      if (!refresh) return cached;
      const live = await listCodexModels().then(parseModelMetadata).catch(() => []);
      return live.length ? live.map((model) => ({
        ...model, contextWindow: model.contextWindow ?? cached.find((entry) => entry.id === model.id)?.contextWindow,
      })) : cached;
    }
    if (module.id === "claude-cli") {
      const binary = resolveExternalCliBinary("claude-cli");
      return binary ? parseModelMetadata((await listClaudeModels(binary)).map((item) => {
        const model = item as { resolvedModel?: string; value?: string };
        return { ...model, id: model?.resolvedModel ?? model?.value };
      })) : [];
    }
    if (module.id !== "openai-compatible" || !endpoint) return [];
    const url = new URL(endpoint);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return [];
    url.pathname = `${url.pathname.replace(/\/$/, "")}/models`;
    url.search = "";
    url.hash = "";
    const response = await fetch(url, {
      headers: key ? { Authorization: `Bearer ${key}` } : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return [];
    return parseModelMetadata((await response.json()).data);
  }
}
