/**
 * Model / thinking-effort decoupling helpers for the composer.
 *
 * Contract (frontend v1, tolerant parsing):
 *   GET /api/llm/catalog -> {
 *     generatedAt?: string; stale?: boolean;
 *     providers: Array<{
 *       mode: string; source?: string; stale?: boolean;
 *       models: Array<{
 *         id: string; label?: string;
 *         efforts?: string[];            // also accepts reasoningLevels / reasoning_levels / supported_reasoning_levels
 *         defaultEffort?: string | null; // also accepts default_reasoning_level / defaultReasoningLevel
 *         contextWindow?: number | null; // also accepts context_window
 *         aliases?: string[];            // legacy combined ids, e.g. "gemini-4-neon-high"
 *       }>;
 *     }>;
 *   }
 * When the endpoint is missing or fails, the composer derives a local catalog from
 * the existing health model lists (`deriveFallbackModels`).
 */

/** Canonical display order of known effort levels; unknown levels sort after these. */
export const EFFORT_ORDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
] as const;

/** Suffixes Antigravity (`agy models`) bakes into combined model ids. */
const LEGACY_SUFFIX_RE = /^(.+?)-(low|medium|high|xhigh)$/;

const EFFORT_TOKEN_RE = /^[a-z][a-z0-9_-]{0,23}$/;

const FALLBACK_EFFORTS_BY_MODE: Record<string, string[]> = {
  "claude-cli": ["low", "medium", "high", "xhigh", "max"],
  "codex-cli": ["low", "medium", "high", "xhigh"],
};

export interface CatalogModel {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort: string | null;
  contextWindow: number | null;
  /** Legacy combined ids that resolve to this model (e.g. agy `-high` variants). */
  aliases: string[];
  /** Optional backend mapping from normalized effort -> raw upstream model id (e.g. agy). */
  effortModelMap?: Record<string, string>;
  /**
   * True when only the frontend fallback knows about this grouping: the backend still expects
   * the combined id (`<id>-<effort>`) on submit.
   */
  legacyCombined: boolean;
}

export interface CatalogProvider {
  mode: string;
  source: string | null;
  stale: boolean;
  models: CatalogModel[];
}

export interface LlmCatalog {
  generatedAt: string | null;
  stale: boolean;
  providers: CatalogProvider[];
}

export function normalizeEffort(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let v = value.trim().toLowerCase().replace(/\s+/g, "");
  if (!v) return null;
  if (v === "x-high" || v === "extra-high" || v === "extrahigh") v = "xhigh";
  if (v === "off") v = "none";
  return EFFORT_TOKEN_RE.test(v) ? v : null;
}

export function sortEfforts(list: readonly string[]): string[] {
  const unique = Array.from(new Set(list.map(normalizeEffort).filter((x): x is string => Boolean(x))));
  const rank = (e: string) => {
    const idx = (EFFORT_ORDER as readonly string[]).indexOf(e);
    return idx === -1 ? EFFORT_ORDER.length : idx;
  };
  return unique.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Split `gemini-4-neon-high` into `{ base: "gemini-4-neon", effort: "high" }`. */
export function splitLegacyEffortModel(modelId: string): { base: string; effort: string | null } {
  const trimmed = (modelId || "").trim();
  const m = LEGACY_SUFFIX_RE.exec(trimmed);
  if (!m) return { base: trimmed, effort: null };
  return { base: m[1], effort: m[2] };
}

function toFinitePositive(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

function pickEffortList(raw: Record<string, unknown>): string[] {
  for (const key of [
    "effortLevels",
    "efforts",
    "reasoningLevels",
    "reasoning_levels",
    "supported_reasoning_levels",
    "supportedReasoningLevels",
  ]) {
    const v = raw[key];
    if (Array.isArray(v)) {
      return sortEfforts(
        v.map((item) =>
          typeof item === "string"
            ? item
            : item && typeof item === "object"
              ? String((item as Record<string, unknown>).effort ?? (item as Record<string, unknown>).id ?? "")
              : "",
        ),
      );
    }
  }
  return [];
}

function parseEffortModelMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const eff = normalizeEffort(k);
    if (!eff || typeof v !== "string" || !v.trim()) continue;
    out[eff] = v.trim();
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function parseCatalogModel(raw: unknown): CatalogModel | null {
  if (typeof raw === "string") {
    const id = raw.trim();
    return id
      ? { id, label: id, efforts: [], defaultEffort: null, contextWindow: null, aliases: [], legacyCombined: false }
      : null;
  }
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!id) return null;
  const efforts = pickEffortList(rec);
  const rawDefault = normalizeEffort(
    rec.defaultEffort ?? rec.default_reasoning_level ?? rec.defaultReasoningLevel ?? null,
  );
  const effortModelMap = parseEffortModelMap(rec.effortModelMap);
  const aliasSet = new Set<string>();
  if (Array.isArray(rec.aliases)) {
    for (const a of rec.aliases) {
      if (typeof a === "string" && a.trim()) aliasSet.add(a.trim());
    }
  }
  if (effortModelMap) {
    for (const rawId of Object.values(effortModelMap)) {
      if (rawId !== id) aliasSet.add(rawId);
    }
  }
  if (typeof rec.rawModelId === "string" && rec.rawModelId.trim() && rec.rawModelId.trim() !== id) {
    aliasSet.add(rec.rawModelId.trim());
  }
  const rawLabel =
    typeof rec.displayName === "string" && rec.displayName.trim()
      ? rec.displayName.trim()
      : typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim()
          : id;
  return {
    id,
    label: rawLabel,
    efforts,
    defaultEffort: rawDefault && efforts.includes(rawDefault) ? rawDefault : null,
    contextWindow: toFinitePositive(rec.contextWindow ?? rec.context_window),
    aliases: Array.from(aliasSet),
    ...(effortModelMap ? { effortModelMap } : {}),
    legacyCombined: false,
  };
}

/** Tolerant parser: never throws, drops malformed entries. */
export function parseLlmCatalog(raw: unknown): LlmCatalog {
  const empty: LlmCatalog = { generatedAt: null, stale: false, providers: [] };
  if (!raw || typeof raw !== "object") return empty;
  const rec = raw as Record<string, unknown>;
  const rawProviders: unknown[] = Array.isArray(rec.modules)
    ? rec.modules
    : Array.isArray(rec.providers)
      ? rec.providers
      : rec.modes && typeof rec.modes === "object"
        ? Object.entries(rec.modes as Record<string, unknown>).map(([mode, models]) => ({ mode, models }))
        : [];
  const providers: CatalogProvider[] = [];
  for (const p of rawProviders) {
    if (!p || typeof p !== "object") continue;
    const pr = p as Record<string, unknown>;
    const mode = typeof pr.mode === "string" ? pr.mode.trim() : typeof pr.id === "string" ? pr.id.trim() : "";
    if (!mode) continue;
    const models = (Array.isArray(pr.models) ? pr.models : [])
      .map(parseCatalogModel)
      .filter((m): m is CatalogModel => Boolean(m));
    providers.push({
      mode,
      source: typeof pr.source === "string" ? pr.source : null,
      stale: pr.stale === true,
      models,
    });
  }
  return {
    generatedAt: typeof rec.generatedAt === "string" ? rec.generatedAt : null,
    stale: rec.stale === true,
    providers,
  };
}

/**
 * Build catalog entries from a flat id list (health fallback). For Antigravity the
 * `-low/-medium/-high/-xhigh` variants collapse into one base model with an effort list.
 */
export function deriveFallbackModels(mode: string, ids: readonly string[]): CatalogModel[] {
  const out: CatalogModel[] = [];
  const byId = new Map<string, CatalogModel>();
  const modeEfforts = FALLBACK_EFFORTS_BY_MODE[mode] || [];
  for (const raw of ids) {
    const id = (raw || "").trim();
    if (!id) continue;
    if (mode === "gemini-cli") {
      const { base, effort } = splitLegacyEffortModel(id);
      if (effort) {
        let entry = byId.get(base);
        if (!entry) {
          entry = {
            id: base,
            label: base,
            efforts: [],
            defaultEffort: null,
            contextWindow: null,
            aliases: [],
            legacyCombined: true,
          };
          byId.set(base, entry);
          out.push(entry);
        }
        entry.efforts = sortEfforts([...entry.efforts, effort]);
        entry.aliases.push(id);
        continue;
      }
    }
    if (byId.has(id)) continue;
    const entry: CatalogModel = {
      id,
      label: id,
      efforts: [...modeEfforts],
      defaultEffort: null,
      contextWindow: null,
      aliases: [],
      legacyCombined: false,
    };
    byId.set(id, entry);
    out.push(entry);
  }
  for (const entry of out) {
    if (entry.legacyCombined && entry.efforts.length > 0) {
      entry.defaultEffort = entry.efforts.includes("high") ? "high" : entry.efforts[entry.efforts.length - 1];
    }
  }
  return out;
}

/** Find the catalog entry for a stored model value, unpacking legacy combined ids. */
export function findCatalogModel(
  models: readonly CatalogModel[],
  storedModelId: string,
): { entry: CatalogModel | null; legacyEffort: string | null } {
  const id = (storedModelId || "").trim();
  if (!id) return { entry: null, legacyEffort: null };
  const direct = models.find((m) => m.id === id);
  if (direct) return { entry: direct, legacyEffort: null };
  for (const m of models) {
    if (!m.effortModelMap) continue;
    for (const [eff, rawId] of Object.entries(m.effortModelMap)) {
      if (rawId === id) return { entry: m, legacyEffort: eff };
    }
  }
  const byAlias = models.find((m) => m.aliases.includes(id));
  const { base, effort } = splitLegacyEffortModel(id);
  if (byAlias) return { entry: byAlias, legacyEffort: effort };
  if (effort) {
    const byBase = models.find((m) => m.id === base);
    if (byBase) return { entry: byBase, legacyEffort: effort };
  }
  return { entry: null, legacyEffort: null };
}

/**
 * Pick the effort to use for a model: keep `desired` when the model supports it, otherwise
 * fall back to the model's defaultEffort, then the first listed level. Returns null when the
 * model exposes no effort levels.
 */
export function pickFallbackEffort(entry: CatalogModel | null, desired: string | null | undefined): string | null {
  if (!entry || entry.efforts.length === 0) return null;
  const want = normalizeEffort(desired);
  if (want && entry.efforts.includes(want)) return want;
  if (entry.defaultEffort && entry.efforts.includes(entry.defaultEffort)) return entry.defaultEffort;
  return entry.efforts[0];
}

export interface ResolvedComposerSelection {
  /** Model id shown in the model pill (legacy suffix stripped). */
  displayModel: string;
  entry: CatalogModel | null;
  /** Effective effort shown in the effort pill (null = model has no effort control). */
  effort: string | null;
  /** True when the stored effort was invalid and the pill shows a fallback level. */
  effortFallback: boolean;
}

export interface StoredComposerEffortParams {
  effectiveMode: string;
  activeModelId: string;
  roomPreferredLlm?: { mode?: string | null; model?: string | null; effort?: string | null } | null;
  globalLlm?: { mode?: string | null; model?: string | null; effort?: string | null } | null;
}

/**
 * Resolve the effective stored effort for the composer, aligned with backend
 * `engine.ts` (`resolveTurnLlmConfig`) precedence:
 * 1. Explicit `roomPreferredLlm.effort` when the room targets `effectiveMode`
 * 2. Legacy `gemini-cli` model suffix (e.g. `gemini-4-neon-low`) when room has no explicit effort
 * 3. Global `globalLlm.effort` when `effectiveMode` and `activeModelId` match global `mode` & `model`
 *    (or when no room model override is set and mode matches global)
 * 4. Otherwise `null` (so `resolveComposerSelection` falls back to the model's catalog default).
 */
export function resolveStoredComposerEffort(params: StoredComposerEffortParams): string | null {
  const { effectiveMode, activeModelId, roomPreferredLlm, globalLlm } = params;
  const activeModel = (activeModelId || "").trim();
  const roomMatchesMode = Boolean(roomPreferredLlm && roomPreferredLlm.mode === effectiveMode);
  const hasRoomModel = Boolean(roomMatchesMode && roomPreferredLlm?.model?.trim());

  if (roomMatchesMode) {
    const roomEffort = normalizeEffort(roomPreferredLlm?.effort);
    if (roomEffort) return roomEffort;
    if (effectiveMode === "gemini-cli" && activeModel) {
      const legacyEffort = splitLegacyEffortModel(activeModel).effort;
      if (legacyEffort) return legacyEffort;
    }
  }

  const globalMode = globalLlm?.mode || "";
  const globalModel = (globalLlm?.model || "").trim();
  const globalEffort = normalizeEffort(globalLlm?.effort);
  if (globalMode === effectiveMode) {
    if (!hasRoomModel || (activeModel && activeModel === globalModel)) {
      return globalEffort;
    }
  }

  return null;
}

export function resolveComposerSelection(
  models: readonly CatalogModel[],
  storedModelId: string,
  storedEffort: string | null | undefined,
): ResolvedComposerSelection {
  const { entry, legacyEffort } = findCatalogModel(models, storedModelId);
  if (!entry) {
    return { displayModel: (storedModelId || "").trim(), entry: null, effort: null, effortFallback: false };
  }
  const desired = normalizeEffort(storedEffort) || legacyEffort;
  const effort = pickFallbackEffort(entry, desired);
  return {
    displayModel: entry.id,
    entry,
    effort,
    effortFallback: Boolean(desired && effort && desired !== effort),
  };
}

/** Model id to send to the backend for a given entry + effort. */
export function buildSubmitModelId(entry: CatalogModel, effort: string | null): string {
  if (entry.legacyCombined && effort) {
    const combined = `${entry.id}-${effort}`;
    if (entry.aliases.includes(combined)) return combined;
  }
  return entry.id;
}

export function formatEffortLabel(effort: string, isZh: boolean): string {
  const zh: Record<string, string> = {
    none: "关闭",
    minimal: "极简",
    low: "低",
    medium: "中",
    high: "高",
    xhigh: "超高",
    max: "极限",
    ultra: "Ultra",
    persistent: "持续",
  };
  const en: Record<string, string> = {
    none: "Off",
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "X-High",
    max: "Max",
    ultra: "Ultra",
    persistent: "Persistent",
  };
  return (isZh ? zh[effort] : en[effort]) || effort;
}
