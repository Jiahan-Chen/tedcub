import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgyUsageTracker } from "./gemini-cli.js";

test("single-step turn (0 tools) reports both turnUsage and lastStepUsage", () => {
  const tracker = createAgyUsageTracker();
  tracker.observe({ inputTokens: 12_000, cachedReadTokens: 48_000, outputTokens: 600 });
  const { turnUsage, lastStepUsage } = tracker.finalize(0);
  assert.deepEqual(turnUsage, { freshInputTokens: 12_000, cacheReadTokens: 48_000, outputTokens: 600 });
  assert.deepEqual(lastStepUsage, turnUsage);
});

test("multi-tool turn with only final cumulative usage reports turnUsage without lastStepUsage", () => {
  const tracker = createAgyUsageTracker();
  tracker.observe({ inputTokens: 64_750, cachedReadTokens: 361_084, outputTokens: 3_200 });
  const { turnUsage, lastStepUsage } = tracker.finalize(4);
  assert.deepEqual(turnUsage, { freshInputTokens: 64_750, cacheReadTokens: 361_084, outputTokens: 3_200 });
  assert.equal(lastStepUsage, undefined);
});

test("multi-tool turn with incremental snapshots computes delta lastStepUsage", () => {
  const tracker = createAgyUsageTracker();
  tracker.observe({ input_tokens: 10_000, cache_read_tokens: 40_000, output_tokens: 400 });
  tracker.observe({ input_tokens: 15_000, cache_read_tokens: 95_000, output_tokens: 900 });
  const { turnUsage, lastStepUsage } = tracker.finalize(2);
  assert.deepEqual(turnUsage, { freshInputTokens: 15_000, cacheReadTokens: 95_000, outputTokens: 900 });
  assert.deepEqual(lastStepUsage, { freshInputTokens: 5_000, cacheReadTokens: 55_000, outputTokens: 500 });
});

test("unmeasured turn never fabricates turnUsage or lastStepUsage", () => {
  const tracker = createAgyUsageTracker();
  tracker.observe({});
  tracker.observe(null);
  const { turnUsage, lastStepUsage } = tracker.finalize(0);
  assert.equal(turnUsage, undefined);
  assert.equal(lastStepUsage, undefined);
});

test("cache write tokens are counted into freshInputTokens", () => {
  const tracker = createAgyUsageTracker();
  tracker.observe({
    input_tokens: 2_000,
    cache_creation_input_tokens: 8_000,
    cache_read_input_tokens: 30_000,
    output_tokens: 500,
  });
  const { turnUsage, lastStepUsage } = tracker.finalize(0);
  assert.deepEqual(turnUsage, { freshInputTokens: 10_000, cacheReadTokens: 30_000, outputTokens: 500 });
  assert.deepEqual(lastStepUsage, turnUsage);
});
