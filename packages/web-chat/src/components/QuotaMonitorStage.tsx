import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, CreditCard, Globe, Loader2, Menu, RefreshCw, RotateCcw, ShieldAlert, Timer, Wallet, WifiOff } from "lucide-react";
import type { I18nKey } from "../i18n";
import { useAppPreferences } from "../preferences";
import { handleFramelessTopbarMouseDown } from "../shell-bridge";
import { ProviderLogo } from "./ProviderLogo";
import {
  dismissConnectivityCooldown,
  loadConnectivity,
  refreshConnectivity,
  useConnectivityStore,
} from "../utils/connectivity-store";
import {
  connectivityHint,
  connectivityStatusMeta,
  connectivitySubStatusMeta,
  formatLatencyMs,
  formatProbeTooltip,
  formatProviderRegionLabel,
  type ConnectivityProviderView,
} from "../utils/connectivity-view";
import { loadQuotas, refreshQuotas, useQuotaResetCard, useQuotaStore } from "../utils/quota-store";
import {
  QUOTA_PACE_TEXT,
  QUOTA_TONE_BAR,
  QUOTA_TONE_TEXT,
  computeQuotaPace,
  formatBalance,
  formatQuotaPaceLabel,
  formatQuotaPaceTooltip,
  formatQuotaReadError,
  formatQuotaUsed,
  formatRelativeAgo,
  formatResetCardExpiry,
  formatResetCountdown,
  groupQuotaOverview,
  isQuotaPlaceholder,
  isQuotaWindowNotApplicable,
  quotaTone,
  quotaEmptyState,
  type QuotaItemView,
  type QuotaResetsView,
  type QuotaSourceView,
} from "../utils/quota-view";

interface QuotaMonitorStageProps {
  onToggleMobileSidebar?: () => void;
}

function ConnectivityCard({ item, isZh }: { item: ConnectivityProviderView; isZh: boolean }) {
  const statusMeta = connectivityStatusMeta(item.status, isZh);
  const apiMeta = connectivitySubStatusMeta(item.api.status, isZh);
  const webMeta = connectivitySubStatusMeta(item.web.status, isZh);
  const regionLabel = formatProviderRegionLabel(item, isZh);
  const hint = connectivityHint(item, isZh);
  const apiTooltip = formatProbeTooltip("API", item.api, isZh);
  const webTooltip = formatProbeTooltip("Web", item.web, isZh);

  return (
    <article
      aria-label={`${item.label} ${statusMeta.label}`}
      className="flex flex-col rounded-xl border border-slate-200/80 bg-white px-3.5 py-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ProviderLogo mode={item.logoMode} className="h-4 w-4 text-slate-800" />
          <span className="truncate text-[12.5px] font-semibold text-slate-900">{item.label}</span>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusMeta.badgeClass}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} aria-hidden="true" />
          {statusMeta.label}
        </span>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10.5px]">
        <span
          className={`rounded-md bg-slate-100 px-1.5 py-0.5 font-medium ${
            item.countryCode ? "text-slate-700" : "text-slate-500"
          }`}
        >
          {regionLabel}
        </span>
        {item.colo && (
          <span
            className="rounded-md bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-500"
            title={isZh ? `出口机房 ${item.colo}` : `Edge colo ${item.colo}`}
          >
            {item.colo}
          </span>
        )}
        {item.maskedIp && (
          <span className="font-mono text-[10px] text-slate-400 tabular-nums" title={isZh ? "脱敏出口 IP" : "Masked exit IP"}>
            {item.maskedIp}
          </span>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-slate-100 pt-2 text-[10.5px]">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <span className={`inline-flex items-center gap-1 ${apiMeta.textClass}`} title={apiTooltip}>
            <span className={`h-1.5 w-1.5 rounded-full ${apiMeta.dotClass}`} aria-hidden="true" />
            <span>API {apiMeta.label}</span>
          </span>
          <span className={`inline-flex items-center gap-1 ${webMeta.textClass}`} title={webTooltip}>
            <span className={`h-1.5 w-1.5 rounded-full ${webMeta.dotClass}`} aria-hidden="true" />
            <span>Web {webMeta.label}</span>
          </span>
        </div>
        <span className="shrink-0 font-mono text-[10px] text-slate-400 tabular-nums">
          {formatLatencyMs(item.latencyMs)}
        </span>
      </div>

      {hint && (
        <div
          className={`mt-2 flex items-start gap-1.5 rounded-lg border px-2 py-1.5 text-[10.5px] leading-snug ${statusMeta.hintBoxClass}`}
        >
          {item.status === "unreachable" ? (
            <WifiOff className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          ) : item.status === "region_blocked" ? (
            <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          ) : (
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          )}
          <span className="min-w-0 break-words">{hint}</span>
        </div>
      )}
    </article>
  );
}

function ConnectivitySection({
  now,
  isZh,
  t,
}: {
  now: number;
  isZh: boolean;
  t: (key: I18nKey) => string;
}) {
  const { snapshot, loading, refreshing, error, cooldownRemainingMs, unavailable } = useConnectivityStore(true);
  const busy = loading || refreshing || snapshot?.refreshing === true;
  const initialLoading = loading && !snapshot;
  const checkedAgo = formatRelativeAgo(snapshot?.checkedAt ?? null, now, isZh);
  const cooldownSec = cooldownRemainingMs !== null ? Math.max(1, Math.ceil(cooldownRemainingMs / 1000)) : null;

  return (
    <section aria-labelledby="quota-connectivity" aria-busy={busy}>
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <h2 id="quota-connectivity" className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-900">
            <Globe className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
            {t("quotas.connectivity.title")}
          </h2>
          {checkedAgo && (
            <span className="text-[11px] text-slate-400 tabular-nums">
              {isZh ? `上次检测 ${checkedAgo}` : `Checked ${checkedAgo}`}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void refreshConnectivity()}
          disabled={busy || unavailable}
          aria-label={busy ? t("quotas.connectivity.checking") : t("quotas.connectivity.recheck")}
          className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-slate-200/90 bg-white px-2.5 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/40 disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>{busy ? t("quotas.connectivity.checking") : t("quotas.connectivity.recheck")}</span>
        </button>
      </div>

      {unavailable ? (
        <div className="rounded-xl border border-slate-200/80 bg-slate-50/60 px-4 py-3 text-[11.5px] text-slate-500">
          {t("quotas.connectivity.unavailable")}
        </div>
      ) : initialLoading ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">{t("quotas.connectivity.loading")}</span>
          <div className="grid grid-cols-3 gap-2.5 max-md:grid-cols-1">
            {["openai", "anthropic", "google"].map((key) => (
              <div
                key={key}
                className="animate-pulse rounded-xl border border-slate-200/80 bg-white px-3.5 py-3"
                aria-hidden="true"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="h-4 w-16 rounded bg-slate-200/80" />
                  <div className="h-4 w-14 rounded-full bg-slate-100" />
                </div>
                <div className="mt-2.5 flex items-center gap-1.5">
                  <div className="h-4 w-16 rounded bg-slate-100" />
                  <div className="h-4 w-20 rounded bg-slate-100" />
                </div>
                <div className="mt-2.5 flex items-center justify-between border-t border-slate-100 pt-2">
                  <div className="h-3.5 w-24 rounded bg-slate-100" />
                  <div className="h-3.5 w-10 rounded bg-slate-100" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : error && !snapshot ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3 text-[11.5px] text-amber-900"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
            <div className="min-w-0">
              <div className="font-medium">{t("quotas.connectivity.loadFailed")}</div>
              <div className="mt-0.5 text-[10.5px] text-amber-800">
                {isZh ? "请检查本地服务连接状态后重试。" : "Please check the local server connection and try again."}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadConnectivity()}
            disabled={busy}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-2.5 text-[11px] font-medium text-amber-900 transition hover:bg-amber-100/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/40 disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} aria-hidden="true" />
            {t("quotas.connectivity.retry")}
          </button>
        </div>
      ) : !snapshot || snapshot.providers.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-slate-50/60 px-4 py-3 text-[11.5px] text-slate-500">
          <span>{t("quotas.connectivity.empty")}</span>
          <button
            type="button"
            onClick={() => void refreshConnectivity()}
            disabled={busy}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} aria-hidden="true" />
            {t("quotas.connectivity.recheck")}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {error && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2 text-[11px] text-amber-800"
            >
              <span>
                {isZh
                  ? "本次重新检测失败，下方保留上次检测结果。"
                  : "Re-check failed; showing the last completed result."}
              </span>
              <button
                type="button"
                onClick={() => void refreshConnectivity()}
                disabled={busy}
                className="shrink-0 rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[10.5px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
              >
                {t("quotas.connectivity.retry")}
              </button>
            </div>
          )}

          {!error && cooldownSec !== null && (
            <div
              role="status"
              className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50 px-3.5 py-1.5 text-[11px] text-slate-600"
            >
              <span>
                {isZh
                  ? `刚刚已完成检测，冷却中（约 ${cooldownSec} 秒后可重新检测）。`
                  : `Checked just now — cooldown active (retry in ~${cooldownSec}s).`}
              </span>
              <button
                type="button"
                onClick={dismissConnectivityCooldown}
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-slate-500 hover:text-slate-800"
              >
                {isZh ? "关闭" : "Dismiss"}
              </button>
            </div>
          )}

          <div className="grid grid-cols-3 gap-2.5 max-md:grid-cols-1">
            {snapshot.providers.map((item) => (
              <ConnectivityCard key={item.provider} item={item} isZh={isZh} />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function WindowCard({ item, now, isZh }: { item: QuotaItemView; now: number; isZh: boolean }) {
  const tone = quotaTone(item);
  const notApplicable = isQuotaWindowNotApplicable(item);
  // Disabled windows never get a bar fill, even if an old snapshot still carries a placeholder percentage.
  const pct = item.disabled ? null : item.remainingPercent;
  const pace = computeQuotaPace(item, now);
  const paceTooltip = pace && pct !== null ? formatQuotaPaceTooltip(pace, pct, isZh) : null;
  const countdown = formatResetCountdown(item.resetsAt, now, isZh);
  const itemAgo = formatRelativeAgo(item.fetchedAt, now, isZh);
  const headline = notApplicable
    ? isZh ? "暂不适用" : "N/A"
    : item.disabled
      ? isZh ? "已停用" : "Disabled"
      : pct === null ? "--" : `${Math.round(pct)}%`;
  const usageNote = notApplicable
    ? isZh ? "该窗口当前不计量" : "Not metered right now"
    : formatQuotaUsed(item, isZh) ?? (isZh ? "剩余比例" : "Remaining");
  return (
    <div className="rounded-xl border border-slate-200/80 bg-white px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate text-[12.5px] font-medium text-slate-900">{item.label}</span>
          {item.window && item.window !== "disabled" && (
            <span className="shrink-0 rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
              {item.window}
            </span>
          )}
          {item.plan && (
            <span className="shrink-0 rounded-md bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700">
              {item.plan}
            </span>
          )}
          {item.account && (
            <span className="shrink-0 font-mono text-[10px] text-slate-400">{item.account}</span>
          )}
        </div>
        <span className={`shrink-0 text-[15px] font-semibold tabular-nums ${QUOTA_TONE_TEXT[tone]}`}>
          {headline}
        </span>
      </div>
      {item.disabled ? (
        <div className="mt-2 h-1.5 w-full rounded-full bg-slate-100" aria-hidden="true" />
      ) : (
        <div className="relative mt-2 flex items-center" title={paceTooltip ?? undefined}>
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct === null ? undefined : Math.round(pct)}
            aria-label={isZh ? `${item.label} 剩余` : `${item.label} remaining`}
          >
            <div
              className={`h-full rounded-full transition-all duration-500 ${QUOTA_TONE_BAR[tone]}`}
              style={{ width: `${pct === null ? 0 : Math.max(pct > 0 ? 2 : 0, pct)}%` }}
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
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-400">
        <span>{usageNote}</span>
        {pace && (
          <span
            className={`font-medium ${tone === "exhausted" ? "text-rose-600" : QUOTA_PACE_TEXT[pace.pace]}`}
            title={paceTooltip ?? undefined}
          >
            {isZh ? `节奏${formatQuotaPaceLabel(pace.pace, true)}` : formatQuotaPaceLabel(pace.pace, false)}
          </span>
        )}
        {countdown && (
          <span className="inline-flex items-center gap-1">
            <Timer className="h-3 w-3" />
            {countdown}
          </span>
        )}
        {itemAgo && (
          <span className="tabular-nums">{isZh ? `更新于 ${itemAgo}` : `updated ${itemAgo}`}</span>
        )}
        {notApplicable ? null : item.disabled ? (
          <span className="font-medium text-rose-600">{isZh ? "已停用" : "Disabled"}</span>
        ) : (
          tone === "exhausted" && <span className="font-medium text-rose-600">{isZh ? "已耗尽" : "Exhausted"}</span>
        )}
        {item.stale && (
          <span className="inline-flex items-center gap-1 text-amber-600" title={item.readError || undefined}>
            <AlertTriangle className="h-3 w-3" />
            {isZh ? "数据可能过期" : "Possibly stale"}
          </span>
        )}
      </div>
    </div>
  );
}

function BalanceCard({ item, now, isZh }: { item: QuotaItemView; now: number; isZh: boolean }) {
  const tone = quotaTone(item);
  const pct = item.remainingPercent;
  const countdown = formatResetCountdown(item.resetsAt, now, isZh);
  const itemAgo = formatRelativeAgo(item.fetchedAt, now, isZh);
  const used = formatQuotaUsed(item, isZh);
  return (
    <div className="rounded-xl border border-slate-200/80 bg-white px-3.5 py-3">
      <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-slate-600">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate">{item.label}</span>
          {item.plan && (
            <span className="shrink-0 rounded-md bg-violet-50 px-1.5 py-0.5 text-[9.5px] font-medium text-violet-700">
              {item.plan}
            </span>
          )}
          {item.account && (
            <span className="shrink-0 font-mono text-[10px] font-normal text-slate-400">{item.account}</span>
          )}
        </div>
        {pct !== null && (
          <span className={`shrink-0 tabular-nums ${QUOTA_TONE_TEXT[tone]}`}>{Math.round(pct)}%</span>
        )}
      </div>
      <div className={`mt-1.5 text-[20px] font-semibold tracking-tight tabular-nums ${tone === "neutral" || tone === "ok" ? "text-slate-900" : QUOTA_TONE_TEXT[tone]}`}>
        {formatBalance(item)}
      </div>
      {pct !== null && (
        <div
          className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
          aria-label={isZh ? `${item.label} 剩余` : `${item.label} remaining`}
        >
          <div
            className={`h-full rounded-full transition-all duration-500 ${QUOTA_TONE_BAR[tone]}`}
            style={{ width: `${Math.max(pct > 0 ? 2 : 0, pct)}%` }}
          />
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-400">
        {used && <span>{used}</span>}
        {item.total !== null && (
          <span className="tabular-nums">
            {isZh ? "总额 " : "of "}
            {formatBalance({ ...item, balance: item.total })}
          </span>
        )}
        {countdown && (
          <span className="inline-flex items-center gap-1">
            <Timer className="h-3 w-3" />
            {countdown}
          </span>
        )}
        {itemAgo && (
          <span className="tabular-nums">{isZh ? `更新于 ${itemAgo}` : `updated ${itemAgo}`}</span>
        )}
        {tone === "exhausted" && <span className="font-medium text-rose-600">{isZh ? "余额不足" : "Depleted"}</span>}
        {item.stale && (
          <span className="inline-flex items-center gap-1 text-amber-600" title={item.readError || undefined}>
            <AlertTriangle className="h-3 w-3" />
            {isZh ? "数据可能过期" : "Possibly stale"}
          </span>
        )}
      </div>
    </div>
  );
}

function ResetCardBanner({
  groupLabel,
  resets,
  now,
  isZh,
  onRedeemed,
}: {
  groupLabel: string;
  resets: QuotaResetsView;
  now: number;
  isZh: boolean;
  onRedeemed: (notice: { kind: "success" | "error"; text: string }) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [selectedCard, setSelectedCard] = useState(1);
  const [submitting, setSubmitting] = useState(false);

  const cardCount = resets.count;
  const effectiveIndex = Math.min(Math.max(1, selectedCard), cardCount);
  const selectedUntil = resets.cards[effectiveIndex - 1]?.until ?? resets.until;
  const expiryText = formatResetCardExpiry(resets.until, now, isZh);

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const result = await useQuotaResetCard(resets.targetKey, resets.cards.length > 1 ? effectiveIndex : 1);
      setConfirming(false);
      onRedeemed({
        kind: "success",
        text: isZh
          ? `${groupLabel} 已使用 1 张重置卡，额度正在刷新。`
          : `${groupLabel}: redeemed 1 reset card. Quotas refreshed.${result.message ? ` (${result.message})` : ""}`,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      onRedeemed({
        kind: "error",
        text: isZh
          ? `${groupLabel} 使用重置卡失败：${message}`
          : `${groupLabel}: failed to use reset card: ${message}`,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mt-2 rounded-xl border border-amber-200/80 bg-amber-50/55 px-3.5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11.5px]">
          <span className="inline-flex items-center gap-1.5 font-medium text-amber-900">
            <RotateCcw className="h-3.5 w-3.5 shrink-0 text-amber-600" />
            {isZh ? `可用重置卡 ×${cardCount}` : `Reset cards ×${cardCount}`}
          </span>
          <span className="rounded-md bg-white/80 px-1.5 py-0.5 text-[10.5px] text-amber-800">
            {isZh ? `最快 ${expiryText}` : `Soonest: ${expiryText}`}
          </span>
        </div>
        {!confirming && (
          <button
            type="button"
            onClick={() => {
              setSelectedCard(1);
              setConfirming(true);
            }}
            disabled={submitting}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-2.5 text-[11px] font-medium text-amber-900 transition hover:bg-amber-100/70 disabled:opacity-50"
          >
            <RotateCcw className="h-3 w-3" />
            {isZh ? "使用重置卡" : "Use reset card"}
          </button>
        )}
      </div>

      {confirming && (
        <div className="mt-2.5 flex flex-col gap-2 border-t border-amber-200/70 pt-2.5 text-[11px] text-amber-950">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {isZh
                ? "确认消耗 1 张重置卡？将立即重置当前限额窗口，此操作不可撤销。"
                : "Spend 1 reset card now? This immediately resets the current limit windows and cannot be undone."}
            </span>
          </div>
          {resets.cards.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10.5px] text-amber-800">{isZh ? "选择卡片：" : "Select card:"}</span>
              {resets.cards.map((card, idx) => {
                const cardNo = idx + 1;
                const active = effectiveIndex === cardNo;
                return (
                  <button
                    key={`${resets.targetKey}-card-${cardNo}`}
                    type="button"
                    onClick={() => setSelectedCard(cardNo)}
                    disabled={submitting}
                    className={`rounded-md border px-2 py-0.5 text-[10.5px] transition ${
                      active
                        ? "border-amber-500 bg-amber-600 font-medium text-white"
                        : "border-amber-200 bg-white text-amber-900 hover:bg-amber-100/60"
                    }`}
                  >
                    {isZh
                      ? `#${cardNo} · ${formatResetCardExpiry(card.until, now, true)}`
                      : `#${cardNo} · ${formatResetCardExpiry(card.until, now, false)}`}
                  </button>
                );
              })}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[10.5px] text-amber-800">
              {isZh
                ? `即将消耗第 ${effectiveIndex} 张（${formatResetCardExpiry(selectedUntil, now, true)}）`
                : `Using card #${effectiveIndex} (${formatResetCardExpiry(selectedUntil, now, false)})`}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setConfirming(false)}
                disabled={submitting}
                className="inline-flex h-7 items-center rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
              >
                {isZh ? "取消" : "Cancel"}
              </button>
              <button
                type="button"
                onClick={() => void handleConfirm()}
                disabled={submitting}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-amber-600 px-2.5 text-[11px] font-medium text-white transition hover:bg-amber-700 disabled:opacity-50"
              >
                {submitting && <Loader2 className="h-3 w-3 animate-spin" />}
                {submitting
                  ? (isZh ? "正在使用…" : "Redeeming…")
                  : (isZh ? "确认使用" : "Confirm reset")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SourceStatusRow({ source, now, isZh }: { source: QuotaSourceView; now: number; isZh: boolean }) {
  const ago = formatRelativeAgo(source.fetchedAt, now, isZh);
  const failed = !source.ok || Boolean(source.readError);
  const bad = failed || source.stale;
  const hasSavedReadings = source.items.some((item) =>
    item.remainingPercent !== null || item.balance !== null || item.disabled === true);
  return (
    <li className="flex items-center justify-between gap-3 py-1.5 text-[11px]">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${bad ? "bg-amber-400" : "bg-emerald-500"}`} aria-hidden="true" />
        <span className="truncate font-medium text-slate-700">{source.label}</span>
        <span className="text-slate-400">
          {failed
            ? formatQuotaReadError(source.readError, isZh)
            : source.stale
              ? (isZh ? "等待新数据" : "Awaiting fresh data")
              : (isZh ? "正常" : "OK")}
          {failed && hasSavedReadings && (isZh ? " · 显示上次读数" : " · Showing last readings")}
        </span>
      </span>
      <span className="shrink-0 tabular-nums text-slate-400">
        {ago ? (isZh ? `更新于 ${ago}` : `updated ${ago}`) : "--"}
      </span>
    </li>
  );
}

export const QuotaMonitorStage = React.memo(function QuotaMonitorStage({ onToggleMobileSidebar }: QuotaMonitorStageProps) {
  const { t, language } = useAppPreferences();
  const isZh = language !== "en";
  const { snapshot, loading, refreshing, error, unavailable } = useQuotaStore(true);
  const [now, setNow] = useState(() => Date.now());
  const [resetNotice, setResetNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  useEffect(() => {
    void loadQuotas();
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const grouped = useMemo(() => groupQuotaOverview(snapshot?.items ?? []), [snapshot]);

  const hasData = (snapshot?.items ?? []).some((item) => !isQuotaPlaceholder(item));
  const backgroundRefreshing = snapshot?.refreshing === true && !error;
  const collecting = refreshing || backgroundRefreshing;
  const emptyState = quotaEmptyState(snapshot, refreshing, error);
  const sourceErrors = useMemo(
    () => (snapshot?.sources ?? []).filter((s) => !s.ok || Boolean(s.readError)),
    [snapshot],
  );
  const initialLoading = loading && !snapshot;
  const updatedAgo = formatRelativeAgo(snapshot?.updatedAt ?? null, now, isZh);

  useEffect(() => {
    if (!backgroundRefreshing) return;
    const timer = setInterval(() => void loadQuotas(), 2_000);
    return () => clearInterval(timer);
  }, [backgroundRefreshing]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-white">
      <header
        onMouseDown={handleFramelessTopbarMouseDown}
        className="flex h-13 shrink-0 select-none items-center justify-between gap-2 border-b border-slate-200/70 px-5 max-md:px-3"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {onToggleMobileSidebar && (
            <button
              type="button"
              onClick={onToggleMobileSidebar}
              aria-label={isZh ? "打开导航" : "Open navigation"}
              className="hidden h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 max-md:inline-flex"
            >
              <Menu className="h-[18px] w-[18px]" />
            </button>
          )}
          <div className="inline-flex min-w-0 items-center gap-2">
            <Wallet className="h-4 w-4 shrink-0 text-emerald-500" />
            <h1 className="truncate text-[14px] font-semibold text-slate-900">{t("quotas.title")}</h1>
          </div>
          {updatedAgo && (
            <span className="text-[11px] text-slate-400 max-md:hidden">
              {isZh ? `更新于 ${updatedAgo}` : `Updated ${updatedAgo}`}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void refreshQuotas()}
          disabled={refreshing || unavailable}
          aria-label={t("quotas.refresh")}
          title={t("quotas.refresh")}
          className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-slate-200/90 bg-white px-2 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${collecting ? "animate-spin" : ""}`} />
          <span className="max-md:hidden">{collecting ? t("quotas.refreshing") : t("quotas.refresh")}</span>
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4 max-md:py-4" aria-busy={loading || collecting}>
        <div className="mx-auto flex w-full max-w-[780px] flex-col gap-5">
          <ConnectivitySection now={now} isZh={isZh} t={t} />

          {unavailable ? (
            <div className="rounded-2xl border border-slate-200/80 bg-slate-50/60 px-5 py-6 text-center text-[12px] text-slate-500">
              {t("quotas.unavailable")}
            </div>
          ) : initialLoading ? (
            <div className="flex h-40 items-center justify-center gap-2 text-[12px] text-slate-400" role="status">
              <Loader2 className="h-4 w-4 animate-spin" />
              {isZh ? "正在读取额度快照…" : "Loading quota snapshot…"}
            </div>
          ) : !hasData ? (
            <>
              <div
                role={emptyState === "failed" ? "alert" : undefined}
                className={`flex flex-col items-center gap-3 rounded-2xl border px-5 py-8 text-center ${
                  emptyState === "failed"
                    ? "border-amber-200 bg-amber-50/60"
                    : "border-slate-200/80 bg-slate-50/60"
                }`}
              >
                {emptyState === "collecting" ? (
                  <div role="status" className="inline-flex items-center gap-2 text-[12px] text-slate-500">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("quotas.refreshing")}
                  </div>
                ) : emptyState === "failed" ? (
                  <>
                    <div className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-amber-900">
                      <AlertTriangle className="h-4 w-4 text-amber-600" />
                      {t("quotas.loadFailed")}
                    </div>
                    <div className="max-w-[460px] text-[11.5px] text-amber-800">
                      {sourceErrors
                        .map((s) => `${s.label} · ${formatQuotaReadError(s.readError, isZh)}`)
                        .join(" / ")}
                    </div>
                  </>
                ) : (
                  <div className="max-w-[420px] text-[12px] text-slate-500">{t("quotas.empty")}</div>
                )}
                <button
                  type="button"
                  onClick={() => void (error ? loadQuotas() : refreshQuotas())}
                  disabled={loading || refreshing}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-[11.5px] font-medium text-white transition hover:bg-slate-800 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading || refreshing ? "animate-spin" : ""}`} />
                  {emptyState === "failed" ? t("quotas.retry") : t("quotas.refresh")}
                </button>
              </div>
              {snapshot && snapshot.sources.length > 0 && (
                <section className="rounded-2xl border border-slate-200/80 bg-slate-50/50 px-5 py-3 max-md:px-3.5">
                  <div className="text-[11.5px] font-semibold text-slate-700">{isZh ? "数据来源" : "Sources"}</div>
                  <ul className="mt-1 divide-y divide-slate-100">
                    {snapshot.sources.map((s) => (
                      <SourceStatusRow key={s.id} source={s} now={now} isZh={isZh} />
                    ))}
                  </ul>
                </section>
              )}
            </>
          ) : (
            <>
              {error && (
                <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2 text-[11.5px] text-amber-800">
                  <span>
                    {isZh ? "最近一次读取失败，下面是上次成功的数据。" : "The last read failed; showing the last good snapshot."}
                  </span>
                  <button
                    type="button"
                    onClick={() => void loadQuotas()}
                    disabled={loading}
                    className="shrink-0 rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                  >
                    {t("quotas.retry")}
                  </button>
                </div>
              )}

              {resetNotice && (
                <div
                  role={resetNotice.kind === "error" ? "alert" : "status"}
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2 text-[11.5px] ${
                    resetNotice.kind === "success"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                      : "border-rose-200 bg-rose-50 text-rose-800"
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5">
                    {resetNotice.kind === "success" ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    ) : (
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-600" />
                    )}
                    {resetNotice.text}
                  </span>
                  <button
                    type="button"
                    onClick={() => setResetNotice(null)}
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium opacity-75 hover:opacity-100"
                  >
                    {isZh ? "关闭" : "Dismiss"}
                  </button>
                </div>
              )}

              <section aria-labelledby="quota-subscriptions">
                <h2 id="quota-subscriptions" className="mb-2.5 inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-900">
                  <Timer className="h-3.5 w-3.5 text-sky-500" />
                  {t("quotas.subscriptions")}
                </h2>
                {grouped.windows.length === 0 ? (
                  <div className="flex h-16 items-center justify-center rounded-xl bg-slate-50/60 text-xs text-slate-400">
                    {isZh ? "没有读到订阅限额" : "No subscription limits reported"}
                  </div>
                ) : (
                  <div className="flex flex-col gap-4">
                    {grouped.windows.map((group) => (
                      <div key={group.key}>
                        <div className="mb-1.5 text-[11px] font-medium text-slate-500">{group.label}</div>
                        <div className="grid grid-cols-2 gap-2.5 max-md:grid-cols-1">
                          {group.items.map((item) => (
                            <WindowCard key={item.key} item={item} now={now} isZh={isZh} />
                          ))}
                        </div>
                        {group.resets.map((resets) => (
                          <ResetCardBanner
                            key={`reset-${resets.targetKey}`}
                            groupLabel={group.label}
                            resets={resets}
                            now={now}
                            isZh={isZh}
                            onRedeemed={setResetNotice}
                          />
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section aria-labelledby="quota-balances">
                <h2 id="quota-balances" className="mb-2.5 inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-900">
                  <CreditCard className="h-3.5 w-3.5 text-violet-500" />
                  {t("quotas.balances")}
                </h2>
                {grouped.balances.length === 0 ? (
                  <div className="flex h-16 items-center justify-center rounded-xl bg-slate-50/60 text-xs text-slate-400">
                    {isZh ? "没有读到 API 余额" : "No API balances reported"}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2.5 max-md:grid-cols-1">
                    {grouped.balances.map((item) => (
                      <BalanceCard key={item.key} item={item} now={now} isZh={isZh} />
                    ))}
                  </div>
                )}
              </section>

              {snapshot && snapshot.sources.length > 0 && (
                <section className="rounded-2xl border border-slate-200/80 bg-slate-50/50 px-5 py-3 max-md:px-3.5">
                  <div className="text-[11.5px] font-semibold text-slate-700">{isZh ? "数据来源" : "Sources"}</div>
                  <ul className="mt-1 divide-y divide-slate-100">
                    {snapshot.sources.map((s) => (
                      <SourceStatusRow key={s.id} source={s} now={now} isZh={isZh} />
                    ))}
                  </ul>
                  <div className="mt-1 text-[10.5px] text-slate-400">
                    {isZh
                      ? "后台每 5 分钟静默刷新，对话结束后自动补刷；使用重置卡后会立即刷新。"
                      : "Refreshed silently every 5 minutes and after each conversation turn; refreshes immediately after redeeming a reset card."}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
});
