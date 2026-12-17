/**
 * Quota / balance view-model helpers (pure, unit-tested).
 *
 * Contract (frontend v1, tolerant parsing):
 *   GET  /api/quotas          -> QuotaSnapshot (served from memory / disk snapshot)
 *   POST /api/quotas/refresh  -> QuotaSnapshot (single-flight; concurrent calls share one run)
 *   QuotaSnapshot = {
 *     updatedAt: string | null; refreshing?: boolean; nextRefreshAt?: string | null;
 *     sources: Array<{
 *       id: string; label?: string; ok?: boolean; stale?: boolean;
 *       readError?: string | null; fetchedAt?: string | null;
 *       items: Array<{
 *         id: string; provider: string;          // agy | claude | codex | deepseek | xiaomi | ...
 *         kind: "window" | "balance"; label?: string;
 *         pool?: string;                          // agy: "gemini" | "3p"
 *         window?: string;                        // "5h" | "7d" | ...
 *         usedPercent?: number | null; remainingPercent?: number | null;   // 0..100
 *         resetsAt?: string | null;
 *         balance?: number | null; total?: number | null; currency?: string | null; unit?: string | null;
 *         status?: "ok" | "low" | "exhausted" | "unknown"; stale?: boolean;
 *       }>;
 *     }>;
 *   }
 */

export type QuotaTone = "ok" | "warn" | "low" | "exhausted" | "neutral";

export interface QuotaResetCardView {
  until: string | null;
}

export interface QuotaResetsView {
  targetKey: string;
  count: number;
  until: string | null;
  cards: QuotaResetCardView[];
}

export interface QuotaItemView {
  key: string;
  sourceId: string;
  sourceLabel: string;
  provider: string;
  kind: "window" | "balance";
  label: string;
  pool: string | null;
  window: string | null;
  /** 0..100, null when unknown (e.g. balance without a total). */
  remainingPercent: number | null;
  usedPercent?: number | null;
  resetsAt: string | null;
  balance: number | null;
  total: number | null;
  currency: string | null;
  unit: string | null;
  status: "ok" | "low" | "exhausted" | "unknown";
  plan?: string | null;
  account?: string | null;
  resets?: QuotaResetsView | null;
  disabled?: boolean;
  stale: boolean;
  readError: string | null;
  fetchedAt: string | null;
}

export interface QuotaSourceView {
  id: string;
  label: string;
  ok: boolean;
  stale: boolean;
  readError: string | null;
  fetchedAt: string | null;
  items: QuotaItemView[];
}

export interface QuotaSnapshotView {
  updatedAt: string | null;
  refreshing: boolean;
  sources: QuotaSourceView[];
  items: QuotaItemView[];
}

const LOW_THRESHOLD = 10;
const WARN_THRESHOLD = 20;

const SOURCE_LABELS: Record<string, string> = {
  magpie: "Magpie",
  agy: "Antigravity",
};

const ENTRY_METADATA: Record<string, { provider: string; pool: string | null; label: string }> = {
  "agy-gemini": { provider: "agy", pool: "gemini", label: "Antigravity · Gemini Models" },
  "agy-3p": { provider: "agy", pool: "3p", label: "Antigravity · Claude / GPT Models" },
  claude: { provider: "claude", pool: null, label: "Claude" },
  codex: { provider: "codex", pool: null, label: "Codex" },
  deepseek: { provider: "deepseek", pool: null, label: "DeepSeek" },
  xiaomi: { provider: "xiaomi", pool: null, label: "Xiaomi MiMo" },
};

function parseCurrencyBalance(
  rawBalance: unknown,
  rawCurrency: string | null,
): { balance: number | null; currency: string | null } {
  const direct = num(rawBalance);
  if (direct !== null) return { balance: direct, currency: rawCurrency };
  if (typeof rawBalance !== "string") return { balance: null, currency: rawCurrency };
  const s = rawBalance.trim();
  if (!s) return { balance: null, currency: rawCurrency };
  let currency = rawCurrency;
  if (!currency) {
    if (/[¥￥]|\b(?:CNY|RMB)\b/i.test(s)) currency = "CNY";
    else if (/\$|\bUSD\b/i.test(s)) currency = "USD";
    else if (/€|\bEUR\b/i.test(s)) currency = "EUR";
    else if (/£|\bGBP\b/i.test(s)) currency = "GBP";
  }
  const cleaned = s.replace(/,/g, "").replace(/[^0-9.-]/g, "");
  const parsed = cleaned ? Number(cleaned) : Number.NaN;
  return { balance: Number.isFinite(parsed) ? parsed : null, currency };
}

function normalizeWindowTag(windowKey: string | null, name: string | null): string | null {
  const key = (windowKey || name || "").trim();
  if (!key) return null;
  const lower = key.toLowerCase();
  if (lower === "5h" || /five hour|5\s*(?:h|hour)/i.test(lower)) return "5h";
  if (lower === "weekly" || lower === "7d" || /weekly|7\s*(?:d|day)/i.test(lower)) return "7d";
  if (lower === "credits" || /credits/i.test(lower)) return "credits";
  if (lower === "disabled") return "disabled";
  return key;
}

function latestIso(values: Array<string | null | undefined>): string | null {
  let bestIso: string | null = null;
  let bestMs = -Infinity;
  for (const v of values) {
    if (!v) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = v;
    }
  }
  return bestIso;
}

function num(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function clampPct(v: number): number {
  return Math.max(0, Math.min(100, v));
}

function parseItem(raw: unknown, source: Omit<QuotaSourceView, "items">, idx: number): QuotaItemView | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const provider = (str(r.provider) || source.id).toLowerCase();
  const parsedBal = parseCurrencyBalance(r.balance, str(r.currency));
  const kind: "window" | "balance" =
    r.kind === "balance" || (r.kind !== "window" && parsedBal.balance !== null) ? "balance" : "window";
  const balance = parsedBal.balance;
  const total = num(r.total);
  const disabled = r.disabled === true;
  const window = normalizeWindowTag(str(r.window), null);
  let remaining: number | null = null;
  // Disabled windows carry placeholder fractions (agy reports remaining_fraction: 1); never surface them.
  const remRaw = disabled ? null : num(r.remainingPercent);
  const usedRaw = disabled ? null : num(r.usedPercent);
  if (remRaw !== null) remaining = clampPct(remRaw);
  else if (usedRaw !== null) remaining = clampPct(100 - usedRaw);
  else if (!disabled && kind === "balance" && balance !== null && total !== null && total > 0) {
    remaining = clampPct((balance / total) * 100);
  }
  let status: QuotaItemView["status"] =
    r.status === "ok" || r.status === "low" || r.status === "exhausted" || r.status === "unknown"
      ? r.status
      : "unknown";
  if (disabled) {
    status = isQuotaWindowNotApplicable({ disabled, window }) ? "unknown" : "exhausted";
  } else if (status === "unknown") {
    if (remaining !== null) status = remaining <= 0 ? "exhausted" : remaining < LOW_THRESHOLD ? "low" : "ok";
    else if (kind === "balance" && balance !== null) status = balance <= 0 ? "exhausted" : "ok";
  }
  const id = str(r.id) || `${provider}-${str(r.pool) || ""}-${str(r.window) || ""}-${idx}`;
  return {
    key: `${source.id}:${id}`,
    sourceId: source.id,
    sourceLabel: source.label,
    provider,
    kind,
    label: str(r.label) || id,
    pool: str(r.pool)?.toLowerCase() ?? null,
    window,
    remainingPercent: remaining,
    usedPercent: usedRaw === null ? null : clampPct(usedRaw),
    resetsAt: str(r.resetsAt),
    balance,
    total,
    currency: parsedBal.currency,
    unit: str(r.unit),
    status,
    plan: str(r.plan),
    account: maskedAccount(r.account),
    disabled,
    stale: source.stale || r.stale === true,
    readError: str(r.readError) || source.readError,
    fetchedAt: str(r.fetchedAt) || str(r.asOf) || source.fetchedAt,
  };
}

function maskedAccount(value: unknown): string | null {
  const account = str(value);
  if (!account) return null;
  return /^[•*]{2,}[a-z0-9]{0,4}$/i.test(account) ? account : "••••";
}

function parseResets(raw: unknown, targetKey: string): QuotaResetsView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const rawList = Array.isArray(r.cards) ? r.cards : Array.isArray(r.each) ? r.each : [];
  const cards: QuotaResetCardView[] = rawList.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const c = item as Record<string, unknown>;
    return [{ until: str(c.until) || str(c.expiresAt) || str(c.expires_at) }];
  });
  const countRaw = num(r.count);
  const count = countRaw !== null ? Math.floor(countRaw) : cards.length;
  if (count <= 0) return null;
  const until = str(r.until) || str(r.expiresAt) || str(r.expires_at) || cards.find((c) => c.until)?.until || null;
  return { targetKey, count, until, cards };
}

function expandBackendEntry(
  raw: unknown,
  source: Omit<QuotaSourceView, "items">,
  entryIdx: number,
): QuotaItemView[] {
  if (!raw || typeof raw !== "object") return [];
  const e = raw as Record<string, unknown>;
  const entryId = str(e.id) || str(e.provider);
  if (!entryId) return [];
  const meta = ENTRY_METADATA[entryId.toLowerCase()] ?? {
    provider: entryId.toLowerCase(),
    pool: null,
    label: entryId,
  };
  const entryStale = source.stale || e.stale === true;
  const entryError = str(e.readError) || source.readError;
  const entryFetchedAt = str(e.asOf) || str(e.fetchedAt) || source.fetchedAt;
  const entryPlan = str(e.plan);
  const entryAccount = maskedAccount(e.account);
  const entryTargetKey = str(e.pin) || entryId;
  const entryResets = parseResets(e.resets, entryTargetKey);
  const entryKind = str(e.kind) || "subscription";
  const windows = Array.isArray(e.windows) ? e.windows : [];
  const parsedBal = parseCurrencyBalance(e.balance, str(e.currency));

  if (entryKind === "balance" || (windows.length === 0 && parsedBal.balance !== null)) {
    const balance = parsedBal.balance;
    const status: QuotaItemView["status"] =
      balance === null ? "unknown" : balance <= 0 ? "exhausted" : "ok";
    return [
      {
        key: `${source.id}:${entryId}`,
        sourceId: source.id,
        sourceLabel: source.label,
        provider: meta.provider,
        kind: "balance",
        label: meta.label,
        pool: meta.pool,
        window: null,
        remainingPercent: null,
        resetsAt: null,
        balance,
        total: null,
        currency: parsedBal.currency,
        unit: str(e.unit),
        status,
        plan: entryPlan,
        account: entryAccount,
        disabled: false,
        stale: entryStale,
        readError: entryError,
        fetchedAt: entryFetchedAt,
      },
    ];
  }

  if (windows.length > 0) {
    const out: QuotaItemView[] = [];
    for (let wIdx = 0; wIdx < windows.length; wIdx++) {
      const wRaw = windows[wIdx];
      if (!wRaw || typeof wRaw !== "object") continue;
      const w = wRaw as Record<string, unknown>;
      const winName = str(w.name);
      const winTag = normalizeWindowTag(str(w.windowKey), winName);
      const amount = num(w.amount);
      const limit = num(w.limit);
      const unit = str(w.unit);
      const disabled = w.disabled === true;
      const isPlanResource = entryKind === "plan" || (amount !== null && limit !== null);
      let remaining: number | null = null;
      // Disabled windows carry placeholder fractions (agy reports remaining_fraction: 1); never surface them.
      const remRaw = disabled ? null : num(w.remainingPercent);
      const usedRaw = disabled ? null : num(w.usedPercent);
      if (remRaw !== null) remaining = clampPct(remRaw);
      else if (usedRaw !== null) remaining = clampPct(100 - usedRaw);
      else if (!disabled && amount !== null && limit !== null && limit > 0) {
        remaining = clampPct((amount / limit) * 100);
      }
      let status: QuotaItemView["status"] = "unknown";
      if (disabled) {
        status = isQuotaWindowNotApplicable({ disabled, window: winTag }) ? "unknown" : "exhausted";
      } else if (remaining !== null) {
        status = remaining <= 0 ? "exhausted" : remaining < LOW_THRESHOLD ? "low" : "ok";
      } else if (amount !== null) {
        status = amount <= 0 ? "exhausted" : "ok";
      }
      out.push({
        key: `${source.id}:${entryId}:${winTag || wIdx}`,
        sourceId: source.id,
        sourceLabel: source.label,
        provider: meta.provider,
        kind: isPlanResource ? "balance" : "window",
        label: meta.label,
        pool: meta.pool,
        window: winTag,
        remainingPercent: remaining,
        usedPercent: usedRaw === null ? null : clampPct(usedRaw),
        resetsAt: str(w.resetsAt),
        balance: isPlanResource ? amount : null,
        total: isPlanResource ? limit : null,
        currency: null,
        unit,
        status,
        plan: entryPlan,
        account: entryAccount,
        resets: entryResets,
        disabled,
        stale: source.stale || (typeof w.stale === "boolean" ? w.stale : entryStale),
        readError: w.stale === false ? source.readError : entryError,
        fetchedAt: str(w.asOf) || entryFetchedAt,
      });
    }
    if (out.length > 0) return out;
  }

  return [
    {
      key: `${source.id}:${entryId}:${entryIdx}`,
      sourceId: source.id,
      sourceLabel: source.label,
      provider: meta.provider,
      kind: entryKind === "plan" ? "balance" : "window",
      label: meta.label,
      pool: meta.pool,
      window: null,
      remainingPercent: null,
      resetsAt: null,
      balance: null,
      total: null,
      currency: null,
      unit: null,
      status: "unknown",
      plan: entryPlan,
      account: entryAccount,
      resets: entryResets,
      disabled: false,
      stale: entryStale,
      readError: entryError,
      fetchedAt: entryFetchedAt,
    },
  ];
}

/**
 * Tolerant parser: never throws.
 * Supports the real backend contract (`{ entries: QuotaEntry[], sources: Record<source, SourceState> }`)
 * as well as legacy `{ sources: Array<{ id, items }> }` and `{ items }` payloads.
 */
export function parseQuotaSnapshot(raw: unknown): QuotaSnapshotView {
  const empty: QuotaSnapshotView = { updatedAt: null, refreshing: false, sources: [], items: [] };
  if (!raw || typeof raw !== "object") return empty;
  const rec = raw as Record<string, unknown>;

  const hasBackendEntries = Array.isArray(rec.entries);
  const hasSourceMap = Boolean(rec.sources && typeof rec.sources === "object" && !Array.isArray(rec.sources));
  if (hasBackendEntries || hasSourceMap) {
    const sourceOrder: string[] = [];
    const sourceMap = new Map<string, QuotaSourceView>();
    const ensureSource = (id: string, stateRaw?: unknown): QuotaSourceView => {
      const existing = sourceMap.get(id);
      if (existing) return existing;
      const sr = stateRaw && typeof stateRaw === "object" ? (stateRaw as Record<string, unknown>) : {};
      const readError = str(sr.readError);
      const stale = sr.stale === true;
      const fetchedAt = str(sr.asOf) || str(sr.fetchedAt);
      const view: QuotaSourceView = {
        id,
        label: str(sr.label) || SOURCE_LABELS[id] || id,
        ok: sr.ok !== false && !readError,
        stale,
        readError,
        fetchedAt,
        items: [],
      };
      sourceMap.set(id, view);
      sourceOrder.push(id);
      return view;
    };

    if (hasSourceMap) {
      for (const [id, stateRaw] of Object.entries(rec.sources as Record<string, unknown>)) {
        if (id.trim()) ensureSource(id.trim(), stateRaw);
      }
    }

    const rawEntries = hasBackendEntries ? (rec.entries as unknown[]) : [];
    for (let i = 0; i < rawEntries.length; i++) {
      const entryRaw = rawEntries[i];
      if (!entryRaw || typeof entryRaw !== "object") continue;
      const sourceId = str((entryRaw as Record<string, unknown>).source) || "default";
      const src = ensureSource(sourceId);
      const expanded = expandBackendEntry(entryRaw, src, i);
      src.items.push(...expanded);
    }

    const sources = sourceOrder.map((id) => sourceMap.get(id)!);
    const items = sources.flatMap((s) => s.items);
    const updatedAt =
      str(rec.updatedAt) ||
      latestIso([...sources.map((s) => s.fetchedAt), ...items.map((it) => it.fetchedAt)]);
    return {
      updatedAt,
      refreshing: rec.refreshing === true,
      sources,
      items,
    };
  }

  const rawSources: unknown[] = Array.isArray(rec.sources)
    ? rec.sources
    : Array.isArray(rec.items)
      ? [{ id: "default", items: rec.items }]
      : [];
  const sources: QuotaSourceView[] = [];
  for (const s of rawSources) {
    if (!s || typeof s !== "object") continue;
    const sr = s as Record<string, unknown>;
    const id = str(sr.id);
    if (!id) continue;
    const base = {
      id,
      label: str(sr.label) || SOURCE_LABELS[id] || id,
      ok: sr.ok !== false && !str(sr.readError),
      stale: sr.stale === true,
      readError: str(sr.readError),
      fetchedAt: str(sr.fetchedAt) || str(sr.asOf),
    };
    const items = (Array.isArray(sr.items) ? sr.items : [])
      .map((it, idx) => parseItem(it, base, idx))
      .filter((x): x is QuotaItemView => Boolean(x));
    sources.push({ ...base, items });
  }
  const items = sources.flatMap((s) => s.items);
  return {
    updatedAt: str(rec.updatedAt) || latestIso(sources.map((s) => s.fetchedAt)),
    refreshing: rec.refreshing === true,
    sources,
    items,
  };
}

type DisabledShape = Pick<QuotaItemView, "disabled"> & { window?: string | null };

/** Whole pool switched off (agy group `disabled: true`, emitted as a single `windowKey: "disabled"` window). */
export function isQuotaPoolDisabled(item: DisabledShape): boolean {
  return item.disabled === true && (item.window == null || item.window === "disabled");
}

/**
 * A single window (e.g. agy 3p-5h) marked `disabled: true` while the pool itself is live, typically because
 * the weekly limit is used up. It has no meaningful percentage: render it neutral as "N/A", never as a bar.
 */
export function isQuotaWindowNotApplicable(item: DisabledShape): boolean {
  return item.disabled === true && item.window != null && item.window !== "disabled";
}

/** Free / unmetered entries with no windows, no balance and no read problem (e.g. opencode-zen-free). */
export function isQuotaPlaceholder(item: QuotaItemView): boolean {
  return (
    !item.disabled &&
    item.remainingPercent === null &&
    (item.usedPercent ?? null) === null &&
    item.balance === null &&
    item.total === null &&
    !(item.resets && item.resets.count > 0) &&
    !item.readError &&
    !item.stale
  );
}

export function quotaTone(
  item: Pick<QuotaItemView, "status" | "remainingPercent" | "disabled"> & { window?: string | null },
): QuotaTone {
  if (isQuotaWindowNotApplicable(item)) return "neutral";
  if (item.disabled || item.status === "exhausted") return "exhausted";
  if (item.remainingPercent === null) return item.status === "low" ? "low" : "neutral";
  if (item.remainingPercent <= 0) return "exhausted";
  if (item.remainingPercent < LOW_THRESHOLD || item.status === "low") return "low";
  if (item.remainingPercent < WARN_THRESHOLD) return "warn";
  return "ok";
}

export const QUOTA_TONE_BAR: Record<QuotaTone, string> = {
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  low: "bg-rose-500",
  exhausted: "bg-rose-600",
  neutral: "bg-slate-400",
};

export const QUOTA_TONE_TEXT: Record<QuotaTone, string> = {
  ok: "text-emerald-700",
  warn: "text-amber-700",
  low: "text-rose-600",
  exhausted: "text-rose-700",
  neutral: "text-slate-500",
};

/** Which provider / pool feeds the given composer selection. */
export function resolveQuotaTarget(
  mode: string,
  model: string,
): { provider: string; pool: string | null } | null {
  const m = (model || "").trim().toLowerCase();
  switch (mode) {
    case "gemini-cli":
      // Gemini and Antigravity's orchestrator models draw on the Gemini pool; Claude / GPT on the 3p pool.
      return { provider: "agy", pool: m.includes("gemini") || m.includes("orchestrator") ? "gemini" : "3p" };
    case "claude-cli":
      return { provider: "claude", pool: null };
    case "codex-cli":
      return { provider: "codex", pool: null };
    case "demo":
    case "ollama":
      return null;
    default: {
      if (!m) return null;
      if (m.includes("deepseek")) return { provider: "deepseek", pool: null };
      if (m.startsWith("xiaomi/") || m.includes("mimo")) return { provider: "xiaomi", pool: null };
      const slash = m.indexOf("/");
      return slash > 0 ? { provider: m.slice(0, slash), pool: null } : null;
    }
  }
}

/**
 * Items relevant to the composer's current (mode, model), most constrained first:
 * whole pool disabled -> real percentages ascending -> single-window N/A -> unknown.
 */
export function selectComposerQuotaItems(
  items: readonly QuotaItemView[],
  mode: string,
  model: string,
): QuotaItemView[] {
  const target = resolveQuotaTarget(mode, model);
  if (!target) return [];
  const matched = items.filter(
    (it) =>
      it.provider === target.provider &&
      (target.pool === null || it.pool === null || it.pool === target.pool) &&
      !isQuotaPlaceholder(it),
  );
  const rank = (it: QuotaItemView) => {
    if (isQuotaPoolDisabled(it)) return -1;
    if (it.remainingPercent !== null) return it.remainingPercent;
    return isQuotaWindowNotApplicable(it) ? 101 : 102;
  };
  return [...matched].sort((a, b) => rank(a) - rank(b));
}

/** Rail badge: worst state across all items (null = nothing to flag). */
export function quotaAlertLevel(items: readonly QuotaItemView[]): "exhausted" | "low" | null {
  let level: "exhausted" | "low" | null = null;
  for (const it of items) {
    const tone = quotaTone(it);
    if (tone === "exhausted") return "exhausted";
    if (tone === "low" || tone === "warn") level = "low";
  }
  return level;
}

export function formatResetCountdown(resetsAt: string | null, nowMs: number, isZh: boolean): string | null {
  if (!resetsAt) return null;
  const t = Date.parse(resetsAt);
  if (!Number.isFinite(t)) return null;
  const diff = t - nowMs;
  if (diff <= 0) return isZh ? "即将重置" : "resetting";
  const totalMin = Math.ceil(diff / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return isZh ? `${days}天${hours}小时后重置` : `resets in ${days}d ${hours}h`;
  if (hours > 0) return isZh ? `${hours}小时${mins}分后重置` : `resets in ${hours}h ${mins}m`;
  return isZh ? `${mins}分钟后重置` : `resets in ${mins}m`;
}

export function formatResetCardExpiry(until: string | null, nowMs: number, isZh: boolean): string {
  if (!until) return isZh ? "永不过期" : "Never expires";
  const t = Date.parse(until);
  if (!Number.isFinite(t)) return isZh ? "永不过期" : "Never expires";
  const diff = t - nowMs;
  if (diff <= 0) return isZh ? "已过期" : "Expired";
  const totalMin = Math.ceil(diff / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return isZh ? `${days}天${hours}小时后过期` : `expires in ${days}d ${hours}h`;
  if (hours > 0) return isZh ? `${hours}小时${mins}分后过期` : `expires in ${hours}h ${mins}m`;
  return isZh ? `${mins}分钟后过期` : `expires in ${mins}m`;
}

export type QuotaPace = "slow" | "steady" | "fast";

export interface QuotaPaceInfo {
  /** Position (0..100) on a remaining-quota bar representing remaining time in the reset window. */
  remainingTimePercent: number;
  /** Elapsed portion (0..100) of the reset window. */
  elapsedTimePercent: number;
  /** remainingPercent - remainingTimePercent: positive means slower/ahead, negative means faster/burning. */
  deltaPercent: number;
  pace: QuotaPace;
}

const PACE_STEADY_BAND = 5;

export function parseQuotaWindowDurationMs(windowTag: string | null): number | null {
  if (!windowTag) return null;
  const s = windowTag.trim().toLowerCase();
  if (s === "5h") return 5 * 3_600_000;
  if (s === "7d" || s === "weekly") return 7 * 86_400_000;
  if (s === "24h" || s === "1d" || s === "daily") return 86_400_000;
  if (s === "30d" || s === "monthly") return 30 * 86_400_000;
  const match = s.match(/^(\d+(?:\.\d+)?)\s*(h|d)$/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  return match[2] === "d" ? value * 86_400_000 : value * 3_600_000;
}

/**
 * Compute reset-window time pace for a remaining-quota progress bar:
 * - Bar width = remainingPercent (100% -> 0%)
 * - Tick mark = remainingTimePercent (100% -> 0%)
 * When remainingPercent > remainingTimePercent, usage is slower than the reset clock;
 * when remainingPercent < remainingTimePercent, usage is faster than the reset clock.
 */
export function computeQuotaPace(
  item: Pick<QuotaItemView, "kind" | "window" | "resetsAt" | "remainingPercent" | "disabled">,
  nowMs: number,
): QuotaPaceInfo | null {
  if (item.kind !== "window" || item.disabled || item.remainingPercent === null || !item.resetsAt) {
    return null;
  }
  const durationMs = parseQuotaWindowDurationMs(item.window);
  if (durationMs === null || durationMs <= 0) return null;
  const resetMs = Date.parse(item.resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const remainingTimeMs = resetMs - nowMs;
  if (remainingTimeMs <= 0 || remainingTimeMs > durationMs) return null;

  const remainingTimePercent = clampPct((remainingTimeMs / durationMs) * 100);
  const elapsedTimePercent = clampPct(100 - remainingTimePercent);
  const remainingQuotaPercent = clampPct(item.remainingPercent);
  const deltaPercent = remainingQuotaPercent - remainingTimePercent;

  let pace: QuotaPace;
  if (remainingQuotaPercent <= 0) {
    pace = "fast";
  } else if (deltaPercent >= PACE_STEADY_BAND) {
    pace = "slow";
  } else if (deltaPercent <= -PACE_STEADY_BAND) {
    pace = "fast";
  } else {
    pace = "steady";
  }

  return { remainingTimePercent, elapsedTimePercent, deltaPercent, pace };
}

export const QUOTA_PACE_TEXT: Record<QuotaPace, string> = {
  slow: "text-emerald-600",
  steady: "text-slate-500",
  fast: "text-amber-600",
};

export function formatQuotaPaceLabel(pace: QuotaPace, isZh: boolean): string {
  if (pace === "slow") return isZh ? "偏慢" : "Slower";
  if (pace === "fast") return isZh ? "偏快" : "Faster";
  return isZh ? "适中" : "On pace";
}

export function formatQuotaPaceTooltip(
  pace: QuotaPaceInfo,
  remainingPercent: number,
  isZh: boolean,
): string {
  const elapsed = Math.round(pace.elapsedTimePercent);
  const timeLeft = Math.round(pace.remainingTimePercent);
  const quotaLeft = Math.round(clampPct(remainingPercent));
  const label = formatQuotaPaceLabel(pace.pace, isZh);
  return isZh
    ? `周期已过 ${elapsed}%（剩 ${timeLeft}% 时间），额度剩 ${quotaLeft}% · 用量${label}（刻度线为按重置时间应剩基准）`
    : `${elapsed}% of window elapsed (${timeLeft}% time left), ${quotaLeft}% quota left · ${label} than pace (tick marks expected remaining)`;
}

export function formatRelativeAgo(iso: string | null, nowMs: number, isZh: boolean): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const sec = Math.max(0, Math.round((nowMs - t) / 1000));
  if (sec < 60) return isZh ? "刚刚" : "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return isZh ? `${min} 分钟前` : `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return isZh ? `${hr} 小时前` : `${hr}h ago`;
  return isZh ? `${Math.round(hr / 24)} 天前` : `${Math.round(hr / 24)}d ago`;
}

export function formatQuotaUsed(item: Pick<QuotaItemView, "usedPercent" | "remainingPercent">, isZh: boolean): string | null {
  const used = item.usedPercent ?? (item.remainingPercent === null ? null : 100 - item.remainingPercent);
  if (used === null) return null;
  return isZh ? `已用 ${Math.round(used)}%` : `${Math.round(used)}% used`;
}

export function formatQuotaReadError(error: string | null, isZh: boolean): string {
  switch (error) {
    case "timeout": return isZh ? "采集超时" : "Collection timed out";
    case "unavailable": return isZh ? "采集器不可用" : "Collector unavailable";
    case "invalid_response": return isZh ? "额度响应无效" : "Invalid quota response";
    default: return isZh ? "采集失败" : "Collection failed";
  }
}

export function quotaEmptyState(snapshot: QuotaSnapshotView | null, refreshing: boolean, error: string | null) {
  if (refreshing || (snapshot?.refreshing && !error)) return "collecting";
  if (error || snapshot?.sources.some((source) => !source.ok || source.readError)) return "failed";
  return "empty";
}

export function formatBalance(item: Pick<QuotaItemView, "balance" | "currency" | "unit">): string {
  if (item.balance === null) return "--";
  const cur = (item.currency || "").toUpperCase();
  const moneyFixed = item.balance.toFixed(2);
  if (cur === "CNY" || cur === "RMB") return `¥${moneyFixed}`;
  if (cur === "USD") return `$${moneyFixed}`;
  if (cur === "EUR") return `€${moneyFixed}`;
  if (cur === "GBP") return `£${moneyFixed}`;
  const unit = item.unit || cur || "";
  const fixed = Math.abs(item.balance) >= 100 ? item.balance.toFixed(0) : item.balance.toFixed(2);
  const rounded = Number.isInteger(item.balance) ? item.balance.toLocaleString("en-US") : fixed;
  return unit ? `${rounded} ${unit}` : rounded;
}

/** Short pill text for the composer: "62%" for windows/credit plans, balance string otherwise. */
export function formatQuotaShort(item: QuotaItemView, isZh = true): string {
  if (isQuotaWindowNotApplicable(item)) return isZh ? "暂不适用" : "N/A";
  if (item.disabled) return isZh ? "已停用" : "Off";
  if (item.kind === "balance") {
    if (item.remainingPercent !== null) return `${Math.round(item.remainingPercent)}%`;
    return formatBalance(item);
  }
  return item.remainingPercent === null ? "--" : `${Math.round(item.remainingPercent)}%`;
}

const WINDOW_ORDER: Record<string, number> = { "5h": 0, "7d": 1 };

export interface QuotaWindowGroup {
  key: string;
  provider: string;
  pool: string | null;
  label: string;
  items: QuotaItemView[];
  resets: QuotaResetsView[];
}

/** Section title for an overview group: agy is split per model pool, other providers stay whole. */
export function quotaGroupLabel(provider: string, pool: string | null): string {
  if (pool) {
    const pooled = ENTRY_METADATA[`${provider}-${pool}`];
    if (pooled) return pooled.label;
  }
  return ENTRY_METADATA[provider]?.label ?? SOURCE_LABELS[provider] ?? provider;
}

/**
 * Overview layout: window items grouped by provider (agy additionally by pool, Gemini before Claude / GPT),
 * each group ordered 5h -> 7d -> others; balances stay flat. Placeholder entries are dropped.
 */
export function groupQuotaOverview(items: readonly QuotaItemView[]): {
  windows: QuotaWindowGroup[];
  balances: QuotaItemView[];
} {
  const groups = new Map<string, QuotaWindowGroup>();
  const balances: QuotaItemView[] = [];
  for (const item of items) {
    if (isQuotaPlaceholder(item)) continue;
    if (item.kind === "balance") {
      balances.push(item);
      continue;
    }
    const pool = item.provider === "agy" ? item.pool : null;
    const key = pool ? `${item.provider}:${pool}` : item.provider;
    let group = groups.get(key);
    if (!group) {
      group = { key, provider: item.provider, pool, label: quotaGroupLabel(item.provider, pool), items: [], resets: [] };
      groups.set(key, group);
    }
    group.items.push(item);
    if (item.resets && item.resets.count > 0 && !group.resets.some((r) => r.targetKey === item.resets!.targetKey)) {
      group.resets.push(item.resets);
    }
  }
  const windows = Array.from(groups.values());
  const order = (it: QuotaItemView) => (it.window ? WINDOW_ORDER[it.window] ?? 2 : 3);
  for (const group of windows) group.items.sort((a, b) => order(a) - order(b));
  const gemini = windows.findIndex((g) => g.key === "agy:gemini");
  const threeP = windows.findIndex((g) => g.key === "agy:3p");
  if (gemini > -1 && threeP > -1 && threeP < gemini) {
    [windows[gemini], windows[threeP]] = [windows[threeP], windows[gemini]];
  }
  return { windows, balances };
}
