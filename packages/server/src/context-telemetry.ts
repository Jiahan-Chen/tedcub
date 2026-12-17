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
  const lastTurn = usage?.lastTurn;
  const stepFreshInputTokens = tokens(last?.freshInputTokens);
  const stepCacheReadTokens = tokens(last?.cacheReadTokens);
  const promptTokens = last ? stepFreshInputTokens + stepCacheReadTokens : tokens(segment.estimatedTokens);
  const context = ratio(promptTokens, contextWindow);
  const soft = ratio(promptTokens, softTokenLimit);
  const turnFreshInputTokens = tokens(lastTurn?.freshInputTokens);
  const turnCacheReadTokens = tokens(lastTurn?.cacheReadTokens);
  const turnPromptTokens = turnFreshInputTokens + turnCacheReadTokens;
  const cacheHitRate = last
    ? ratio(stepCacheReadTokens, promptTokens)
    : lastTurn && turnPromptTokens > 0
      ? ratio(turnCacheReadTokens, turnPromptTokens)
      : null;
  return {
    segmentId: segment.segmentId,
    promptTokens,
    freshInputTokens: last ? stepFreshInputTokens : turnFreshInputTokens,
    cacheReadTokens: last ? stepCacheReadTokens : turnCacheReadTokens,
    outputTokens: tokens(last?.outputTokens ?? lastTurn?.outputTokens),
    contextWindow, softTokenLimit,
    contextPercent: context === null ? null : 100 * context,
    softLimitPercent: soft === null ? null : 100 * soft,
    cacheHitRate,
    segmentCacheHitRate: ratio(tokens(usage?.segmentCacheReadTokens), tokens(usage?.segmentInputTokens)),
    segmentInputTokens: tokens(usage?.segmentInputTokens),
    segmentCacheReadTokens: tokens(usage?.segmentCacheReadTokens),
    isEstimated: !last,
  };
}
