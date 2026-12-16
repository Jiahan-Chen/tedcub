import type { SegmentMeta } from "@chat-sop/sop-kernel";

function tokens(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0;
}

function ratio(numerator: number, denominator: number): number | null {
  return Number.isFinite(denominator) && denominator > 0 ? Math.min(1, numerator / denominator) : null;
}

export function buildContextTelemetry(segment: SegmentMeta, contextWindow: number, softTokenLimit: number) {
  const usage = segment.contextUsage;
  const last = usage?.lastStep;
  const freshInputTokens = tokens(last?.freshInputTokens);
  const cacheReadTokens = tokens(last?.cacheReadTokens);
  const promptTokens = last ? freshInputTokens + cacheReadTokens : tokens(segment.estimatedTokens);
  const context = ratio(promptTokens, contextWindow);
  const soft = ratio(promptTokens, softTokenLimit);
  return {
    segmentId: segment.segmentId,
    promptTokens, freshInputTokens, cacheReadTokens, outputTokens: tokens(last?.outputTokens),
    contextWindow, softTokenLimit,
    contextPercent: context === null ? null : 100 * context,
    softLimitPercent: soft === null ? null : 100 * soft,
    cacheHitRate: last ? ratio(cacheReadTokens, promptTokens) : null,
    segmentCacheHitRate: ratio(tokens(usage?.segmentCacheReadTokens), tokens(usage?.segmentInputTokens)),
    segmentInputTokens: tokens(usage?.segmentInputTokens),
    segmentCacheReadTokens: tokens(usage?.segmentCacheReadTokens),
    isEstimated: !last,
  };
}
