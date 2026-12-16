import assert from "node:assert/strict";
import { test } from "node:test";
import { buildContextTelemetry } from "./context-telemetry.js";
import type { SegmentMeta } from "@chat-sop/sop-kernel";

const segment: SegmentMeta = {
  segmentId: "seg_001", index: 1, messageCount: 2, estimatedTokens: 36, startedAt: "",
};

test("context uses the last step, segment ratio uses pooled exact counts", () => {
  const telemetry = buildContextTelemetry({
    ...segment, contextUsage: {
      model: "m", provider: "codex-cli",
      lastStep: { freshInputTokens: 5, cacheReadTokens: 0, outputTokens: 10 },
      segmentInputTokens: 800, segmentCacheReadTokens: 600,
    },
  }, 100, 50);
  assert.equal(telemetry.promptTokens, 5);
  assert.equal(telemetry.contextPercent, 5);
  assert.equal(telemetry.cacheHitRate, 0);
  assert.equal(telemetry.segmentCacheHitRate, 0.75);
  assert.equal(telemetry.isEstimated, false);
});

test("estimated and empty contexts have no fabricated hit rate", () => {
  const telemetry = buildContextTelemetry(segment, 100, 0);
  assert.equal(telemetry.contextPercent, 36);
  assert.equal(telemetry.softLimitPercent, null);
  assert.equal(telemetry.cacheHitRate, null);
  assert.equal(telemetry.isEstimated, true);
  assert.equal(buildContextTelemetry({ ...segment, estimatedTokens: NaN }, 0, 0).promptTokens, 0);
});
