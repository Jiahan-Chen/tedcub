import assert from "node:assert/strict";
import test from "node:test";
import {
  contextRingColor,
  contextTone,
  formatPercent,
  formatRatePercent,
  hasContextData,
  parseContextTelemetry,
  readRoomContextTelemetry,
  ringPercent,
  safePercent,
} from "./context-telemetry";

test("empty room / missing telemetry never yields NaN or Infinity", () => {
  assert.equal(parseContextTelemetry(undefined), null);
  assert.equal(readRoomContextTelemetry({}), null);
  const t = parseContextTelemetry({ promptTokens: 0, contextWindow: 0, softTokenLimit: null });
  assert.ok(t);
  assert.equal(t.contextPercent, null);
  assert.equal(t.softLimitPercent, null);
  assert.equal(t.cacheHitRate, null);
  assert.equal(hasContextData(t), false);
  assert.equal(formatPercent(t.contextPercent), "--");
  assert.equal(formatRatePercent(t.cacheHitRate), "--");
  assert.equal(safePercent(10, 0), null);
  assert.equal(safePercent(null, 100), null);
});

test("percentages are recomputed from last-step tokens and clamped to 100 for the native window", () => {
  const t = parseContextTelemetry({
    freshInputTokens: 20_000,
    cacheReadTokens: 80_000,
    contextWindow: 200_000,
    softTokenLimit: 60_000,
    contextPercent: 999, // ignored: raw tokens win
  })!;
  assert.equal(t.promptTokens, 100_000);
  assert.equal(t.contextPercent, 50);
  assert.ok(Math.abs(t.softLimitPercent! - 166.6667) < 0.01, "soft watermark may exceed 100 before rollover");
  assert.equal(ringPercent(t), 50, "ring defaults to native window occupancy");
  assert.equal(t.cacheHitRate, 0.8);

  const over = parseContextTelemetry({ promptTokens: 300_000, contextWindow: 200_000 })!;
  assert.equal(over.contextPercent, 100);
  assert.equal(ringPercent(over), 100);

  const softOnly = parseContextTelemetry({ promptTokens: 42_000, contextWindow: null, softTokenLimit: 60_000 })!;
  assert.equal(ringPercent(softOnly), 70, "falls back to soft watermark when native window is absent");
});

test("backend-provided percents/rates are used when raw tokens are absent; 0..100 rates normalized", () => {
  const t = parseContextTelemetry({ contextPercent: 42, cacheHitRate: 87, segmentCacheHitRate: 0.5, isEstimated: true })!;
  assert.equal(t.contextPercent, 42);
  assert.equal(t.cacheHitRate, 0.87);
  assert.equal(t.segmentCacheHitRate, 0.5);
  assert.equal(t.isEstimated, true);
  assert.equal(ringPercent(t), 42);
});

test("negative / non-numeric fields are rejected", () => {
  const t = parseContextTelemetry({ promptTokens: -5, contextWindow: "abc", cacheHitRate: -0.2 })!;
  assert.equal(t.promptTokens, null);
  assert.equal(t.contextWindow, null);
  assert.equal(t.cacheHitRate, null);
});

test("segment cache hit rate derives from segmentPromptTokens or backend segmentInputTokens", () => {
  const t = parseContextTelemetry({ promptTokens: 10, segmentPromptTokens: 1000, segmentCacheReadTokens: 250 })!;
  assert.equal(t.segmentCacheHitRate, 0.25);

  const fromBackend = parseContextTelemetry({
    segmentId: "seg_001",
    promptTokens: 60,
    freshInputTokens: 60,
    cacheReadTokens: 0,
    contextWindow: 1000,
    softTokenLimit: 60000,
    contextPercent: 6,
    softLimitPercent: 0.1,
    cacheHitRate: 0,
    segmentCacheHitRate: 0.4,
    segmentInputTokens: 150,
    segmentCacheReadTokens: 60,
    isEstimated: false,
  })!;
  assert.equal(fromBackend.cacheHitRate, 0, "real zero cache hit is preserved as 0");
  assert.equal(fromBackend.segmentPromptTokens, 150);
  assert.equal(fromBackend.segmentCacheHitRate, 0.4);
});

test("estimated backend payload with explicit null cacheHitRate does not fabricate 0%", () => {
  const estimated = parseContextTelemetry({
    segmentId: "seg_001",
    promptTokens: 42_000,
    freshInputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    contextWindow: 1_000_000,
    softTokenLimit: 60_000,
    contextPercent: 4.2,
    softLimitPercent: 70,
    cacheHitRate: null,
    segmentCacheHitRate: null,
    segmentInputTokens: 0,
    segmentCacheReadTokens: 0,
    isEstimated: true,
  })!;
  assert.equal(estimated.isEstimated, true);
  assert.equal(estimated.cacheHitRate, null);
  assert.equal(estimated.segmentCacheHitRate, null);
  assert.equal(formatRatePercent(estimated.cacheHitRate), "--");
  assert.ok(Math.abs(ringPercent(estimated)! - 4.2) < 0.01, "ring shows native 4.2%, not soft 70%");

  const realNonZero = parseContextTelemetry({
    promptTokens: 1000,
    freshInputTokens: 200,
    cacheReadTokens: 800,
    contextWindow: 100_000,
    isEstimated: false,
  })!;
  assert.equal(realNonZero.cacheHitRate, 0.8);
});

test("tone + colour scale", () => {
  assert.equal(contextTone(null), "ok");
  assert.equal(contextTone(59), "ok");
  assert.equal(contextTone(70), "warn");
  assert.equal(contextTone(90), "high");
  assert.match(contextRingColor(0), /^hsl\(152 /);
  assert.match(contextRingColor(100), /^hsl\(350 /);
  assert.match(contextRingColor(Number.NaN), /^hsl\(152 /);
});
