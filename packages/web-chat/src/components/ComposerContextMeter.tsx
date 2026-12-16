import React, { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Gauge, Loader2, Scissors } from "lucide-react";
import {
  contextRingColor,
  formatPercent,
  formatRatePercent,
  formatTokensCompact,
  hasContextData,
  ringPercent,
  type ContextTelemetryView,
} from "../utils/context-telemetry";

const RING_SIZE = 18;
const RING_STROKE = 2.5;

function ContextRing({ percent }: { percent: number | null }) {
  const r = (RING_SIZE - RING_STROKE) / 2;
  const c = 2 * Math.PI * r;
  const p = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const dash = (p / 100) * c;
  return (
    <svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden="true" className="shrink-0 -rotate-90">
      <circle cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={r} fill="none" stroke="#e2e8f0" strokeWidth={RING_STROKE} />
      {p > 0 && (
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={r}
          fill="none"
          stroke={contextRingColor(p)}
          strokeWidth={RING_STROKE}
          strokeLinecap="round"
          strokeDasharray={`${dash.toFixed(2)} ${c.toFixed(2)}`}
          style={{ transition: "stroke-dasharray 300ms ease, stroke 300ms ease" }}
        />
      )}
    </svg>
  );
}

function DetailRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-2.5 py-1">
      <span className="text-[11px] text-slate-500">{label}</span>
      <span className="text-right">
        <span className="text-[11.5px] font-semibold tabular-nums text-slate-800">{value}</span>
        {hint && <span className="ml-1 text-[10px] tabular-nums text-slate-400">{hint}</span>}
      </span>
    </div>
  );
}

/**
 * Context occupancy ring + cache-hit % for the current room. Shows a muted ring (no numbers)
 * until the first real turn reports prompt tokens, so an empty chat never shows NaN%.
 */
export function ComposerContextMeter({
  telemetry,
  isZh,
  onForceRollover,
  onOpenTokenOptimization,
}: {
  telemetry: ContextTelemetryView | null;
  isZh: boolean;
  onForceRollover?: () => Promise<void> | void;
  onOpenTokenOptimization?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [rolling, setRolling] = useState(false);
  const ready = hasContextData(telemetry);
  const ring = ready ? ringPercent(telemetry) : null;
  const usingSoftFallback = Boolean(ready && telemetry.contextPercent === null && telemetry.softLimitPercent !== null);
  const cache = ready ? telemetry.cacheHitRate : null;
  const pctDigits = (v: number | null) => (v !== null && v > 0 && v < 10 ? 1 : 0);
  const ringText = formatPercent(ring, pctDigits(ring));
  const cacheText = formatRatePercent(cache);

  const summary = ready
    ? isZh
      ? `${usingSoftFallback ? "切段水位" : "上下文"} ${ringText} · 缓存命中 ${cacheText}${telemetry.isEstimated ? "（估算）" : ""}`
      : `${usingSoftFallback ? "Rollover" : "Context"} ${ringText} · Cache hit ${cacheText}${telemetry.isEstimated ? " (est.)" : ""}`
    : isZh
      ? "发送消息后显示上下文占用与缓存命中"
      : "Context usage & cache hits appear after the first reply";

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label={isZh ? `${summary}，点击查看明细` : `${summary}. Click for details`}
          title={summary}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-1.5 text-[11px] font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
        >
          <ContextRing percent={ring} />
          {ready && (
            <>
              <span className="tabular-nums @max-[420px]:hidden">{ringText}</span>
              <span className="tabular-nums text-slate-400 @max-[560px]:hidden" aria-hidden="true">
                {isZh ? `缓存 ${cacheText}` : `cache ${cacheText}`}
              </span>
            </>
          )}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="end"
          sideOffset={8}
          className="z-50 w-72 rounded-2xl border border-slate-200/90 bg-white p-1.5 text-xs text-slate-700 shadow-2xl"
        >
          <div className="mb-1 flex items-center justify-between gap-2 border-b border-slate-100 px-2.5 py-1.5">
            <span className="font-medium text-slate-600">{isZh ? "本段上下文" : "Current segment context"}</span>
            {ready && telemetry.isEstimated && (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700">
                {isZh ? "估算值" : "Estimated"}
              </span>
            )}
          </div>
          {!ready ? (
            <div className="px-2.5 py-3 text-[11px] leading-snug text-slate-400">
              {isZh
                ? "这段对话还没有完成的回复。发送第一条消息后，这里会显示上下文占用和缓存命中率。"
                : "No completed reply in this segment yet. Usage and cache hit rate show up after the first reply."}
            </div>
          ) : (
            <div className="py-0.5">
              <DetailRow
                label={isZh ? "模型窗口占用" : "Native window"}
                value={formatPercent(telemetry.contextPercent, pctDigits(telemetry.contextPercent))}
                hint={`${formatTokensCompact(telemetry.promptTokens)} / ${telemetry.contextWindow ? formatTokensCompact(telemetry.contextWindow) : "--"}`}
              />
              <DetailRow
                label={isZh ? "Tedcub 切段水位" : "Rollover watermark"}
                value={formatPercent(telemetry.softLimitPercent, pctDigits(telemetry.softLimitPercent))}
                hint={`${formatTokensCompact(telemetry.promptTokens)} / ${telemetry.softTokenLimit ? formatTokensCompact(telemetry.softTokenLimit) : "--"}`}
              />
              <div className="mx-2.5 my-1 border-t border-slate-100" />
              <DetailRow
                label={isZh ? "最近一轮缓存命中" : "Last turn cache hit"}
                value={formatRatePercent(telemetry.cacheHitRate)}
                hint={
                  telemetry.cacheHitRate !== null && telemetry.cacheReadTokens !== null
                    ? isZh
                      ? `命中 ${formatTokensCompact(telemetry.cacheReadTokens)}`
                      : `${formatTokensCompact(telemetry.cacheReadTokens)} cached`
                    : undefined
                }
              />
              <DetailRow
                label={isZh ? "本段累计缓存命中" : "Segment cache hit"}
                value={formatRatePercent(telemetry.segmentCacheHitRate)}
                hint={
                  telemetry.segmentTurns !== null
                    ? isZh
                      ? `${telemetry.segmentTurns} 轮`
                      : `${telemetry.segmentTurns} turns`
                    : telemetry.segmentPromptTokens !== null && telemetry.segmentPromptTokens > 0
                      ? `${formatTokensCompact(telemetry.segmentCacheReadTokens)} / ${formatTokensCompact(telemetry.segmentPromptTokens)}`
                      : undefined
                }
              />
            </div>
          )}
          {(onForceRollover || onOpenTokenOptimization) && (
            <div className="mt-1 flex items-center justify-end gap-1 border-t border-slate-100 px-1.5 pt-1.5">
              {onOpenTokenOptimization && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenTokenOptimization();
                  }}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
                >
                  <Gauge className="h-3 w-3" />
                  {isZh ? "Token 优化" : "Token settings"}
                </button>
              )}
              {onForceRollover && (
                <button
                  type="button"
                  disabled={rolling || !ready}
                  onClick={async () => {
                    setRolling(true);
                    try {
                      await onForceRollover();
                      setOpen(false);
                    } finally {
                      setRolling(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2 py-0.5 text-[10.5px] font-medium text-white transition hover:bg-slate-800 disabled:opacity-40"
                >
                  {rolling ? <Loader2 className="h-3 w-3 animate-spin" /> : <Scissors className="h-3 w-3" />}
                  {isZh ? "立即切段" : "New segment"}
                </button>
              )}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
