import React, { useEffect, useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { AlertTriangle, ArrowUpRight, Loader2, RefreshCw } from "lucide-react";
import { refreshQuotas, useQuotaStore } from "../utils/quota-store";
import {
  QUOTA_PACE_TEXT,
  QUOTA_TONE_BAR,
  QUOTA_TONE_TEXT,
  computeQuotaPace,
  formatBalance,
  formatQuotaPaceLabel,
  formatQuotaPaceTooltip,
  formatQuotaShort,
  formatRelativeAgo,
  formatResetCountdown,
  isQuotaWindowNotApplicable,
  quotaTone,
  selectComposerQuotaItems,
  type QuotaItemView,
} from "../utils/quota-view";

function useNow(active: boolean, intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [active, intervalMs]);
  return now;
}

export function QuotaItemRow({ item, now, isZh }: { item: QuotaItemView; now: number; isZh: boolean }) {
  const tone = quotaTone(item);
  const countdown = formatResetCountdown(item.resetsAt, now, isZh);
  const notApplicable = isQuotaWindowNotApplicable(item);
  // Disabled windows never get a bar, even if an old snapshot still carries a placeholder percentage.
  const pct = item.disabled ? null : item.remainingPercent;
  const pace = computeQuotaPace(item, now);
  const paceTooltip = pace && pct !== null ? formatQuotaPaceTooltip(pace, pct, isZh) : null;
  return (
    <div className="rounded-xl px-2.5 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[11.5px] font-medium text-slate-800">{item.label}</span>
        <span className={`shrink-0 text-[11.5px] font-semibold tabular-nums ${QUOTA_TONE_TEXT[tone]}`}>
          {notApplicable
            ? isZh
              ? "暂不适用"
              : "N/A"
            : item.disabled
            ? isZh
              ? "已停用"
              : "Disabled"
            : item.kind === "balance"
              ? item.remainingPercent !== null
                ? `${formatBalance(item)} (${Math.round(item.remainingPercent)}%)`
                : formatBalance(item)
              : pct === null
                ? "--"
                : isZh
                  ? `剩 ${Math.round(pct)}%`
                  : `${Math.round(pct)}% left`}
        </span>
      </div>
      {pct !== null && (
        <div className="relative mt-1.5 flex items-center" title={paceTooltip ?? undefined}>
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
            aria-label={item.label}
          >
            <div
              className={`h-full rounded-full transition-all duration-300 ${QUOTA_TONE_BAR[tone]}`}
              style={{ width: `${Math.max(pct > 0 ? 3 : 0, pct)}%` }}
            />
          </div>
          {pace && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 h-3 w-[2px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-slate-800/80 ring-1 ring-white"
              style={{ left: `${pace.remainingTimePercent}%` }}
            />
          )}
        </div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-slate-400">
        {pace && (
          <span
            className={`font-medium ${tone === "exhausted" ? "text-rose-600" : QUOTA_PACE_TEXT[pace.pace]}`}
            title={paceTooltip ?? undefined}
          >
            {isZh ? `节奏${formatQuotaPaceLabel(pace.pace, true)}` : formatQuotaPaceLabel(pace.pace, false)}
          </span>
        )}
        {item.total !== null && (
          <span className="tabular-nums">
            {isZh ? "总额 " : "of "}
            {formatBalance({ ...item, balance: item.total })}
          </span>
        )}
        {countdown && <span>{countdown}</span>}
        {item.window && item.window !== "disabled" && <span className="font-mono">{item.window}</span>}
        {notApplicable ? (
          <span>{isZh ? "该窗口当前不计量" : "Not metered right now"}</span>
        ) : item.disabled ? (
          <span className="font-medium text-rose-600">{isZh ? "已停用" : "Disabled"}</span>
        ) : (
          tone === "exhausted" && <span className="font-medium text-rose-600">{isZh ? "已耗尽" : "Exhausted"}</span>
        )}
        {item.stale && (
          <span className="inline-flex items-center gap-0.5 text-amber-600" title={item.readError || undefined}>
            <AlertTriangle className="h-2.5 w-2.5" />
            {isZh ? "数据可能过期" : "Possibly stale"}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Inline quota bar / balance badge for the composer's current (mode, model). Renders nothing when
 * the quota endpoint is not deployed or no quota source covers the current model.
 */
export function ComposerQuotaIndicator({
  mode,
  model,
  isZh,
  onOpenQuotaMonitor,
}: {
  mode: string;
  model: string;
  isZh: boolean;
  onOpenQuotaMonitor?: () => void;
}) {
  const { snapshot, refreshing, error, unavailable } = useQuotaStore(true);
  const [open, setOpen] = useState(false);
  const now = useNow(open);

  const items = useMemo(
    () => (snapshot ? selectComposerQuotaItems(snapshot.items, mode, model) : []),
    [snapshot, mode, model],
  );

  if (unavailable || items.length === 0) return null;

  const primary = items[0];
  const secondary = items.length > 1 ? items[1] : null;
  const visibleItems = secondary ? [primary, secondary] : [primary];
  const anyStale = visibleItems.some((it) => it.stale);
  const updatedAgo = formatRelativeAgo(primary.fetchedAt || snapshot?.updatedAt || null, now, isZh);

  const formatItemSummary = (it: QuotaItemView) => {
    const shortText = formatQuotaShort(it, isZh);
    const winTag = it.window && it.window !== "disabled" && it.window !== "credits" ? `${it.window} ` : "";
    if (isQuotaWindowNotApplicable(it)) {
      return isZh ? `${it.label} ${winTag}暂不适用` : `${it.label} ${winTag}N/A`;
    }
    if (it.disabled) return isZh ? `${it.label}：已停用` : `${it.label}: disabled`;
    if (it.kind === "balance" && it.remainingPercent === null) {
      return isZh ? `${it.label}：余额 ${shortText}` : `${it.label}: balance ${shortText}`;
    }
    return isZh ? `${it.label} ${winTag}剩余 ${shortText}` : `${it.label} ${winTag}${shortText} left`;
  };
  const summary = visibleItems.map(formatItemSummary).join(" · ");

  const renderInlineSlot = (it: QuotaItemView, isSecondary: boolean) => {
    const tone = quotaTone(it);
    const shortText = formatQuotaShort(it, isZh);
    const showBar = !it.disabled && it.remainingPercent !== null;
    const pace = showBar ? computeQuotaPace(it, now) : null;
    const winLabel =
      it.window && it.window !== "disabled" && it.window !== "credits" ? it.window : null;
    return (
      <span
        key={it.key}
        className={`inline-flex items-center gap-1 ${isSecondary ? "@max-[560px]:hidden" : ""}`}
      >
        {isSecondary && <span className="text-slate-300" aria-hidden="true">·</span>}
        {winLabel && (
          <span className="font-mono text-[10px] text-slate-400">{winLabel}</span>
        )}
        {showBar ? (
          <span className="relative inline-flex h-1.5 w-7 items-center @max-[480px]:hidden" aria-hidden="true">
            <span className="h-full w-full overflow-hidden rounded-full bg-slate-200/80">
              <span
                className={`block h-full rounded-full ${QUOTA_TONE_BAR[tone]}`}
                style={{ width: `${Math.max(it.remainingPercent! > 0 ? 6 : 0, it.remainingPercent!)}%` }}
              />
            </span>
            {pace && (
              <span
                className="pointer-events-none absolute top-1/2 h-2.5 w-[1.5px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-slate-700/80"
                style={{ left: `${pace.remainingTimePercent}%` }}
              />
            )}
          </span>
        ) : (
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${QUOTA_TONE_BAR[tone]}`} aria-hidden="true" />
        )}
        <span className={`whitespace-nowrap tabular-nums ${QUOTA_TONE_TEXT[tone]}`}>{shortText}</span>
      </span>
    );
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label={isZh ? `${summary}，点击查看额度详情` : `${summary}. Click for quota details`}
          title={summary}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
        >
          {renderInlineSlot(primary, false)}
          {secondary && renderInlineSlot(secondary, true)}
          {anyStale && <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" aria-hidden="true" />}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={8}
          className="z-50 w-72 rounded-2xl border border-slate-200/90 bg-white p-1.5 text-xs text-slate-700 shadow-2xl"
        >
          <div className="mb-1 flex items-center justify-between gap-2 border-b border-slate-100 px-2.5 py-1.5">
            <span className="font-medium text-slate-600">{isZh ? "当前模型额度" : "Quota for this model"}</span>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void refreshQuotas()}
              aria-label={isZh ? "刷新额度" : "Refresh quota"}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
            >
              {refreshing ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
              <span>{refreshing ? (isZh ? "刷新中" : "Refreshing") : isZh ? "刷新" : "Refresh"}</span>
            </button>
          </div>
          <div className="max-h-64 space-y-0.5 overflow-y-auto">
            {items.map((item) => (
              <QuotaItemRow key={item.key} item={item} now={now} isZh={isZh} />
            ))}
          </div>
          {(error || primary.readError) && (
            <div className="mx-1.5 mt-1 rounded-lg bg-amber-50 px-2 py-1 text-[10px] leading-snug text-amber-800">
              {isZh ? "最近一次读取失败，显示的是上次成功的数据。" : "Last read failed; showing the last good snapshot."}
            </div>
          )}
          <div className="mt-1 flex items-center justify-between gap-2 border-t border-slate-100 px-2.5 pt-1.5 text-[10px] text-slate-400">
            <span>{updatedAgo ? (isZh ? `更新于 ${updatedAgo}` : `Updated ${updatedAgo}`) : ""}</span>
            {onOpenQuotaMonitor && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenQuotaMonitor();
                }}
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
              >
                {isZh ? "查看全部额度" : "All quotas"}
                <ArrowUpRight className="h-3 w-3" />
              </button>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
