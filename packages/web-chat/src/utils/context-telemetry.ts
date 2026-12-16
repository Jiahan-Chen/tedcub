/**
 * Per-room context occupancy & cache-hit view model (pure, unit-tested).
 *
 * Contract (frontend v1): `room.contextTelemetry`, also accepted at top level of SSE `done`
 * results and `turn_status` events.
 *   {
 *     segmentId?: string; updatedAt?: string;
 *     promptTokens: number | null;      // last step of last turn: freshInput + cacheRead (NOT summed across steps)
 *     freshInputTokens?: number; cacheReadTokens?: number;
 *     contextWindow: number | null; softTokenLimit: number | null;
 *     contextPercent?: number | null; softLimitPercent?: number | null;   // 0..100
 *     cacheHitRate?: number | null; segmentCacheHitRate?: number | null;  // 0..1
 *     segmentTurns?: number; segmentPromptTokens?: number; segmentCacheReadTokens?: number;
 *     isEstimated?: boolean;
 *   }
 * The frontend recomputes percentages from raw tokens when present and never renders NaN/Infinity.
 */

export interface ContextTelemetryView {
  segmentId: string | null;
  updatedAt: string | null;
  promptTokens: number | null;
  freshInputTokens: number | null;
  cacheReadTokens: number | null;
  contextWindow: number | null;
  softTokenLimit: number | null;
  /** 0..100, clamped; null when unknown. */
  contextPercent: number | null;
  /** 0..100+ (may exceed 100 before rollover); null when unknown. */
  softLimitPercent: number | null;
  /** 0..1 */
  cacheHitRate: number | null;
  /** 0..1 */
  segmentCacheHitRate: number | null;
  segmentTurns: number | null;
  segmentPromptTokens: number | null;
  segmentCacheReadTokens: number | null;
  isEstimated: boolean;
}

function nonNeg(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}

function positive(v: unknown): number | null {
  const n = nonNeg(v);
  return n !== null && n > 0 ? n : null;
}

/** ratio → 0..1, accepting either 0..1 or 0..100 inputs. */
function rate(v: unknown): number | null {
  const n = nonNeg(v);
  if (n === null) return null;
  const r = n > 1 ? n / 100 : n;
  return Math.max(0, Math.min(1, r));
}

export function safePercent(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || denominator <= 0) return null;
  const p = (numerator / denominator) * 100;
  return Number.isFinite(p) ? Math.max(0, p) : null;
}

export function parseContextTelemetry(raw: unknown): ContextTelemetryView | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const fresh = nonNeg(r.freshInputTokens);
  const cacheRead = nonNeg(r.cacheReadTokens);
  let promptTokens = nonNeg(r.promptTokens);
  if (promptTokens === null && (fresh !== null || cacheRead !== null)) {
    promptTokens = (fresh ?? 0) + (cacheRead ?? 0);
  }
  const contextWindow = positive(r.contextWindow);
  const softTokenLimit = positive(r.softTokenLimit);

  const computedCtx = safePercent(promptTokens, contextWindow);
  const ctxPct = computedCtx ?? nonNeg(r.contextPercent);
  const computedSoft = safePercent(promptTokens, softTokenLimit);
  const softPct = computedSoft ?? nonNeg(r.softLimitPercent);

  const isEstimated = r.isEstimated === true;
  const explicitNullCacheHit = "cacheHitRate" in r && r.cacheHitRate === null;
  let cacheHitRate = rate(r.cacheHitRate);
  if (
    cacheHitRate === null &&
    !explicitNullCacheHit &&
    !isEstimated &&
    promptTokens !== null &&
    promptTokens > 0 &&
    cacheRead !== null &&
    (fresh ?? 0) + cacheRead > 0
  ) {
    cacheHitRate = Math.max(0, Math.min(1, cacheRead / promptTokens));
  }
  const segPrompt = nonNeg(r.segmentPromptTokens ?? r.segmentInputTokens);
  const segCache = nonNeg(r.segmentCacheReadTokens);
  const explicitNullSegCacheHit = "segmentCacheHitRate" in r && r.segmentCacheHitRate === null;
  let segmentCacheHitRate = rate(r.segmentCacheHitRate);
  if (
    segmentCacheHitRate === null &&
    !explicitNullSegCacheHit &&
    segPrompt !== null &&
    segPrompt > 0 &&
    segCache !== null
  ) {
    segmentCacheHitRate = Math.max(0, Math.min(1, segCache / segPrompt));
  }

  return {
    segmentId: typeof r.segmentId === "string" ? r.segmentId : null,
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : null,
    promptTokens,
    freshInputTokens: fresh,
    cacheReadTokens: cacheRead,
    contextWindow,
    softTokenLimit,
    contextPercent: ctxPct === null ? null : Math.min(100, ctxPct),
    softLimitPercent: softPct,
    cacheHitRate,
    segmentCacheHitRate,
    segmentTurns: nonNeg(r.segmentTurns),
    segmentPromptTokens: segPrompt,
    segmentCacheReadTokens: segCache,
    isEstimated,
  };
}

/** Telemetry is only worth rendering once at least one real turn produced prompt tokens. */
export function hasContextData(t: ContextTelemetryView | null): t is ContextTelemetryView {
  return Boolean(t && t.promptTokens !== null && t.promptTokens > 0);
}

/**
 * Percent that drives the ring: defaults to the model's native context window occupancy so users
 * can read true remaining model capacity at a glance; falls back to Tedcub's soft rollover
 * watermark only when native contextWindow is unavailable.
 */
export function ringPercent(t: ContextTelemetryView): number | null {
  if (t.contextPercent !== null) return Math.min(100, t.contextPercent);
  return t.softLimitPercent !== null ? Math.min(100, t.softLimitPercent) : null;
}

export type ContextTone = "ok" | "warn" | "high";

export function contextTone(percent: number | null): ContextTone {
  if (percent === null || percent < 70) return "ok";
  if (percent < 85) return "warn";
  return "high";
}

/** Stroke color interpolated green → amber → rose by percent. */
export function contextRingColor(percent: number | null): string {
  const p = percent === null || !Number.isFinite(percent) ? 0 : Math.max(0, Math.min(100, percent));
  // hue 152 (emerald) → 38 (amber) → 350 (rose)
  const hue = p <= 60 ? 152 - (p / 60) * 114 : 38 - ((p - 60) / 40) * 48;
  const normalized = (hue + 360) % 360;
  return `hsl(${normalized.toFixed(0)} 72% 45%)`;
}

export function formatPercent(v: number | null, digits = 0): string {
  if (v === null || !Number.isFinite(v)) return "--";
  return `${v.toFixed(digits)}%`;
}

export function formatRatePercent(r: number | null): string {
  return r === null ? "--" : formatPercent(r * 100, 0);
}

export function formatTokensCompact(n: number | null): string {
  if (n === null || !Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

/** Pull telemetry from a room-like object without depending on the shared VirtualRoom type. */
export function readRoomContextTelemetry(room: unknown): ContextTelemetryView | null {
  if (!room || typeof room !== "object") return null;
  return parseContextTelemetry((room as { contextTelemetry?: unknown }).contextTelemetry);
}
